import { AGENT_BINDING_SOURCE, LEAF_NODE_SOURCES } from './helpers/executionMechanismSources'
import { readDaemonGraphSource } from './helpers/daemonGraphSource'
// RFC-345 — executable drift locks for canonical rosters, exact public
// 覆盖验收条款：AC-B4b（写入会话带事务钩子——统一 apply 引擎里是
//   `prestage` / `bindTransaction` / `rollForward` / `afterCommitted` / `compensate`，
//   取代了通用 bundle 引擎那组 `claimInTx` / `revalidateInTx` / `finalizeInTx`）
//   （编号锚点由 rfc271-ac-coverage.test.ts 机械核查，别删）
// contracts, production descriptor bindings, and purpose-specific participants.

import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  ACL_RESOURCE_TYPES,
  BUNDLE_RESOURCE_TYPES,
  GRANT_RESOURCE_TYPES,
  INTENT_RESOURCE_TYPES,
  type AclResourceType,
  type BundleResourceType,
  type GrantResourceType,
  type IntentResourceType,
  type Workgroup,
} from '@agent-workflow/shared'
import {
  type AgentCatalogResource,
  type CatalogSelectorKind,
  type FrozenIntegrationTriggerResourceSnapshot,
  type FrozenTaskExecutionResourceSnapshot,
  type IntegrationTriggerResourceRequest,
  type McpCatalogResource,
  type PluginCatalogResource,
  type ResourceMemoryScopeRef,
  type SkillCatalogResource,
  type TaskExecutionResourceRequest,
  type VersionedIntentResourceChangesetPlan,
} from '../src/modules/resource-catalog/public/types'
import { type PackageResourceKind } from '@/modules/resource-catalog/domain/resourceKinds'
import {
  ACL_CATALOG_KINDS,
  CATALOG_SELECTOR_KINDS,
  GRANT_TARGET_KINDS,
  PACKAGE_RESOURCE_KINDS,
  asAclCatalogKind,
  asCatalogSelectorKind,
  type AclCatalogKind,
  type GrantTargetKind,
} from '../src/modules/resource-catalog/domain/resourceKinds'
import type { IntentResourceChangesetReceipt } from '../src/modules/resource-catalog/infrastructure/aggregateAdapters/intentApplyResourceParticipants'
import { resourceRef } from '../src/modules/resource-catalog/domain/resourceRef'
import type {
  SkillFileCommands,
  SkillVersionCommands,
} from '@/modules/resource-catalog/application/skills/operationContracts'
import type {
  AgentQueries,
  McpQueries,
  PluginQueries,
  SkillFileQueries,
  SkillQueries,
  SkillVersionQueries,
  WorkflowQueries,
  WorkflowValidationQueries,
  WorkgroupQueries,
} from '../src/modules/resource-catalog/public/queries'
import type { AgentReferenceQueries } from '@/modules/resource-catalog/application/agents/queryContracts'
import type {
  McpAclIdentityParticipant,
  TaskExecutionResourceSnapshotInTx,
} from '../src/modules/resource-catalog/public/participants'
import type { SkillZipImportParticipant } from '@/modules/resource-catalog/application/skills/operationContracts'
import type { MemoryResourceScopeAccessParticipant } from '../src/modules/memory/application/ports/resourceScopeAccess'
import type {
  McpCatalogModule,
  McpOperationDescriptors,
  ResourcePackageCatalogModule,
  ResourcePackageOperationDescriptors,
} from '../src/modules/resource-catalog/public/operations'
import type { AgentOperationDescriptors } from '@/modules/resource-catalog/application/agents/operationContracts'
import type { WorkgroupOperationDescriptors } from '@/modules/resource-catalog/application/workgroups/operationContracts'
import type { PluginOperationDescriptors } from '@/modules/resource-catalog/application/plugins/operationContracts'
import type { SkillOperationDescriptors } from '@/modules/resource-catalog/application/skills/operationContracts'
import type { WorkflowOperationDescriptors } from '@/modules/resource-catalog/application/workflows/operationContracts'
import type { PostgresqlResourcePackageTransactionParticipants } from '../src/modules/resource-catalog/infrastructure/aggregateAdapters/postgresqlResourcePackageMutationParticipants'
import type {
  AgentCatalogModule,
  PluginCatalogModule,
  SkillCatalogModule,
  WorkflowCatalogModule,
  WorkgroupCatalogModule,
} from '@/modules/resource-catalog/application/catalogModules'
import type {
  AgentPackageMutation,
  CapabilityTemplatePackageMutation,
  McpPackageMutation,
  PluginPackageMutation,
  SkillPackageMutation,
  WorkflowPackageMutation,
  WorkgroupPackageMutation,
} from '@/modules/resource-catalog/application/package/preparedMutations'

type Equal<Left, Right> =
  (<T>() => T extends Left ? 1 : 2) extends <T>() => T extends Right ? 1 : 2
    ? (<T>() => T extends Right ? 1 : 2) extends <T>() => T extends Left ? 1 : 2
      ? true
      : false
    : false

function assertType<T extends true>(value: T): void {
  void value
}

assertType<Equal<AclCatalogKind, AclResourceType>>(true)
assertType<Equal<GrantTargetKind, GrantResourceType>>(true)
assertType<Equal<PackageResourceKind, BundleResourceType>>(true)
assertType<Equal<CatalogSelectorKind, IntentResourceType>>(true)
assertType<
  Equal<
    TaskExecutionResourceRequest['kind'],
    'workflow-launch' | 'agent-injection' | 'call-workflow' | 'call-workgroup'
  >
>(true)
assertType<
  Equal<
    FrozenTaskExecutionResourceSnapshot['kind'],
    'workflow-launch' | 'agent-injection' | 'call-workflow' | 'call-workgroup'
  >
>(true)
assertType<
  Equal<
    IntegrationTriggerResourceRequest['kind'],
    | 'scheduled-workflow'
    | 'scheduled-agent'
    | 'scheduled-workgroup'
    | 'webhook-workflow'
    | 'webhook-digital-employee'
  >
>(true)
assertType<
  Equal<FrozenIntegrationTriggerResourceSnapshot['kind'], IntegrationTriggerResourceRequest['kind']>
>(true)
assertType<Equal<ResourceMemoryScopeRef['kind'], 'agent' | 'workflow'>>(true)
assertType<Equal<VersionedIntentResourceChangesetPlan['kind'], CatalogSelectorKind>>(true)
// RFC-359：收据类型搬出 `public/`（只在 RC 自己的提交臂与 intent 的编排之间流动，
// 而 intent 拿到它是经 `IntentApplyResourceSession` 这个 infrastructure 合同）。
// 判据照旧——闭集仍是 `CatalogSelectorKind`，只是从新家取。
assertType<Equal<IntentResourceChangesetReceipt['kind'], CatalogSelectorKind>>(true)
assertType<Equal<AgentPackageMutation['kind'], 'agent-create' | 'agent-update'>>(true)
assertType<Equal<SkillPackageMutation['kind'], 'skill-create' | 'skill-update'>>(true)
assertType<Equal<McpPackageMutation['kind'], 'mcp-create' | 'mcp-update'>>(true)
assertType<Equal<PluginPackageMutation['kind'], 'plugin-create' | 'plugin-update'>>(true)
assertType<Equal<WorkflowPackageMutation['kind'], 'workflow-create' | 'workflow-update'>>(true)
assertType<Equal<WorkgroupPackageMutation['kind'], 'workgroup-create' | 'workgroup-update'>>(true)
assertType<
  Equal<
    CapabilityTemplatePackageMutation['kind'],
    | 'capability-framework-create'
    | 'capability-framework-update'
    | 'capability-binding-create'
    | 'capability-binding-update'
    | 'capability-template-create'
    | 'capability-template-update'
  >
>(true)
// RFC-359（apply 引擎合一，plan §5dy）—— 资源包的整族**公共**参与者合同随通用 bundle 引擎
// 退役（`*ParticipantInTx` / `*Participant` / `ResourcePackageMutationParticipants` /
// `ResourcePackageApplyTx` / `ResourcePackageApplyScenarioProvider`）。它们锁的「七条臂」闭集
// 现在钉在生产在用的那一份上——见本文件下方的
// `PostgresqlResourcePackageTransactionParticipants` 断言，闭集逐字不变。
assertType<
  Equal<
    Extract<keyof ResourcePackageOperationDescriptors, string>,
    'inspect' | 'apply' | 'getPreview' | 'getReceipt' | 'exports'
  >
>(true)
assertType<Equal<Extract<keyof ResourcePackageCatalogModule, string>, 'operations'>>(true)
// RFC-359（apply 引擎合一，plan §5dy）：legacy 那份参与者随通用 bundle 引擎一起退役，
// 七条臂的闭集判据改钉在**生产在用的那一份**上——名字变了，闭集本身逐字不变。
assertType<
  Equal<
    keyof PostgresqlResourcePackageTransactionParticipants,
    'agents' | 'skills' | 'mcps' | 'plugins' | 'workflows' | 'workgroups' | 'capabilityTemplates'
  >
>(true)
assertType<Equal<Extract<keyof TaskExecutionResourceSnapshotInTx, string>, 'loadAuthorized'>>(true)
// RFC-359：`IntentApplyResourceParticipantInTx` 随 legacy 会话一起退役；现行会话交出的是
// `{participant, commitSucceeded}` 的 transaction attempt（提交后还有一条尾巴要等外层事务提交
// 之后才放行），它不从 `public/` 出——RFC-349 的 provider-cutover 账本只能缩不能涨。
assertType<Equal<Extract<keyof MemoryResourceScopeAccessParticipant<unknown>, string>, 'accessOf'>>(
  true,
)
assertType<Equal<Extract<keyof AgentQueries, string>, 'list' | 'get'>>(true)
assertType<Equal<Extract<keyof AgentReferenceQueries, string>, 'labels'>>(true)
assertType<
  Equal<
    Extract<keyof AgentOperationDescriptors, string>,
    'getAcl' | 'updateAcl' | 'list' | 'get' | 'create' | 'update' | 'delete' | 'rename'
  >
>(true)
assertType<
  Equal<
    Extract<keyof AgentCatalogModule, string>,
    | 'queries'
    | 'referenceQueries'
    | 'dependencyQueries'
    | 'resourceIntegrityQueries'
    | 'importQueries'
    | 'operations'
  >
>(true)
assertType<Equal<Extract<keyof SkillFileCommands, string>, 'write' | 'delete'>>(true)
assertType<Equal<Extract<keyof SkillVersionCommands, string>, 'restore'>>(true)
assertType<Equal<Extract<keyof SkillQueries, string>, 'list' | 'get' | 'content'>>(true)
assertType<Equal<Extract<keyof SkillFileQueries, string>, 'list' | 'read'>>(true)
assertType<Equal<Extract<keyof SkillVersionQueries, string>, 'list' | 'diff' | 'content'>>(true)
assertType<
  Equal<
    Extract<keyof SkillOperationDescriptors, string>,
    | 'getAcl'
    | 'updateAcl'
    | 'list'
    | 'get'
    | 'create'
    | 'save'
    | 'delete'
    | 'content'
    | 'listFiles'
    | 'readFile'
    | 'writeFile'
    | 'deleteFile'
    | 'listVersions'
    | 'diffVersions'
    | 'getVersionContent'
    | 'restoreVersion'
  >
>(true)
assertType<Equal<Extract<keyof SkillZipImportParticipant, string>, 'parse' | 'commit'>>(true)
assertType<
  Equal<
    Extract<keyof SkillCatalogModule, string>,
    | 'fileCommands'
    | 'versionCommands'
    | 'queries'
    | 'fileQueries'
    | 'versionQueries'
    | 'zipImport'
    | 'operations'
  >
>(true)
assertType<Equal<Extract<keyof McpQueries, string>, 'list' | 'get'>>(true)
assertType<Equal<Extract<keyof McpAclIdentityParticipant, string>, 'load' | 'nextUpdatedAt'>>(true)
assertType<
  Equal<
    Extract<keyof McpOperationDescriptors, string>,
    'getAcl' | 'updateAcl' | 'list' | 'get' | 'create' | 'update' | 'delete' | 'rename'
  >
>(true)
assertType<
  Equal<Extract<keyof McpCatalogModule, string>, 'queries' | 'operations' | 'participants'>
>(true)
assertType<Equal<Extract<keyof PluginQueries, string>, 'list' | 'get'>>(true)
assertType<
  Equal<
    Extract<keyof PluginOperationDescriptors, string>,
    | 'getAcl'
    | 'updateAcl'
    | 'list'
    | 'get'
    | 'create'
    | 'update'
    | 'delete'
    | 'rename'
    | 'checkUpdate'
    | 'upgrade'
  >
>(true)
assertType<Equal<Extract<keyof PluginCatalogModule, string>, 'queries' | 'operations'>>(true)
assertType<Equal<Extract<keyof WorkflowQueries, string>, 'list' | 'get'>>(true)
assertType<
  Equal<
    Extract<keyof WorkflowValidationQueries, string>,
    // RFC-358: `validateCandidate` 是无既有行的候选校验（意图链路）。
    'validateStored' | 'validateDraft' | 'validateCandidate'
  >
>(true)
assertType<
  Equal<
    Extract<keyof WorkflowOperationDescriptors, string>,
    'getAcl' | 'updateAcl' | 'list' | 'get' | 'create' | 'copy' | 'update' | 'delete'
  >
>(true)
assertType<
  Equal<
    Extract<keyof WorkflowCatalogModule, string>,
    'queries' | 'validationQueries' | 'operations'
  >
>(true)
assertType<Equal<Extract<keyof WorkgroupQueries, string>, 'list' | 'get'>>(true)
assertType<
  Equal<
    Extract<keyof WorkgroupOperationDescriptors, string>,
    'getAcl' | 'updateAcl' | 'list' | 'get' | 'create' | 'copy' | 'update' | 'delete' | 'rename'
  >
>(true)
assertType<Equal<Extract<keyof WorkgroupCatalogModule, string>, 'queries' | 'operations'>>(true)

const agentResourceTypeProbe: AgentCatalogResource | null = null
const skillResourceTypeProbe: SkillCatalogResource | null = null
const mcpResourceTypeProbe: McpCatalogResource | null = null
const pluginResourceTypeProbe: PluginCatalogResource | null = null
const workgroupResourceTypeProbe: Workgroup | null = null
void agentResourceTypeProbe
void skillResourceTypeProbe
void mcpResourceTypeProbe
void pluginResourceTypeProbe
void workgroupResourceTypeProbe

describe('RFC-345 T1 resource-catalog contracts', () => {
  test('the 15/16/7/6 rosters are the shared canonical tuple objects', () => {
    expect(ACL_CATALOG_KINDS).toBe(ACL_RESOURCE_TYPES)
    expect(GRANT_TARGET_KINDS).toBe(GRANT_RESOURCE_TYPES)
    expect(PACKAGE_RESOURCE_KINDS).toBe(BUNDLE_RESOURCE_TYPES)
    expect(CATALOG_SELECTOR_KINDS).toBe(INTENT_RESOURCE_TYPES)

    expect(ACL_CATALOG_KINDS).toHaveLength(15)
    expect(GRANT_TARGET_KINDS).toHaveLength(16)
    expect(PACKAGE_RESOURCE_KINDS).toHaveLength(7)
    expect(CATALOG_SELECTOR_KINDS).toHaveLength(6)
    expect(GRANT_TARGET_KINDS.at(-1)).toBe('scheduled_task')
    expect(PACKAGE_RESOURCE_KINDS.at(-1)).toBe('capability_template')
    expect(CATALOG_SELECTOR_KINDS).toEqual([
      'agent',
      'skill',
      'mcp',
      'plugin',
      'workflow',
      'workgroup',
    ])
  })

  test('cross-roster conversion only happens through named narrowings', () => {
    expect(asAclCatalogKind('scheduled_task')).toBeNull()
    expect(asAclCatalogKind('employee_tool')).toBe('employee_tool')
    // RFC-359（apply 引擎合一，plan §5dw）：`asPackageResourceKind` 这个**公共面**窄化点的
    // 唯一生产消费者是 legacy 提交路径（`legacyResourcePackageCommit.ts`），随合一退役后
    // 它零消费者。公共面不留没人跨的窄化点——同名的内部版本仍在
    // `domain/resourceKinds.ts`，需要时由模块内自己用。
    expect(asCatalogSelectorKind('workgroup')).toBe('workgroup')
    expect(asCatalogSelectorKind('capability_template')).toBeNull()
    expect(resourceRef('scheduled_task', 'schedule-1')).toEqual({
      kind: 'scheduled_task',
      id: 'schedule-1',
    })
  })

  test('public entrypoints stay data-only and cannot grow a generic loader or writer', () => {
    const publicDir = resolve(import.meta.dir, '../src/modules/resource-catalog/public')
    const allowedFiles = new Set([
      'commands.ts',
      'events.ts',
      'operations.ts',
      'participants.ts',
      'queries.ts',
      'types.ts',
    ])
    const files = readdirSync(publicDir).filter((name) => name.endsWith('.ts'))
    expect(files.every((name) => allowedFiles.has(name))).toBe(true)

    const source = files.map((name) => readFileSync(resolve(publicDir, name), 'utf8')).join('\n')
    for (const forbiddenImport of [
      // RFC-642: the legacy `@/auth/actor` is gone; the context's actor port is just as internal.
      "application/ports/actor'",
      "from '@/platform/persistence/sqlite/",
      "from '@/services/",
      "from 'drizzle-orm'",
      "from 'hono'",
      "from 'node:fs'",
    ]) {
      expect(source).not.toContain(forbiddenImport)
    }
    for (const forbiddenContract of [
      'ResourceService',
      'ResourceRepository<',
      'load<TSnapshot>',
      'repositoryFor(',
      'apply(kind, unknown)',
    ]) {
      expect(source).not.toContain(forbiddenContract)
    }
  })

  test('ACL policy, application owner and SQLite registry keep their layer boundaries', () => {
    const sourceRoot = resolve(import.meta.dir, '../src')
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = resolve(dir, entry.name)
        return entry.isDirectory() ? walk(path) : entry.name.endsWith('.ts') ? [path] : []
      })
    const sources = walk(sourceRoot).map((path) => ({
      path,
      source: readFileSync(path, 'utf8'),
    }))

    const registryUsers = sources
      .filter(({ source }) => /\b(?:SQLITE_)?ACL_TABLES\b/.test(source))
      .map(({ path }) => path)
    expect(registryUsers.length).toBeGreaterThan(0)
    expect(
      registryUsers.every((path) => path.includes('/modules/resource-catalog/infrastructure/')),
    ).toBe(true)

    const domain = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/domain/resourceAccess.ts'),
      'utf8',
    )
    for (const forbiddenImport of [
      "from '@/auth/",
      "from '@/platform/persistence/sqlite/",
      "from '@/platform/errors/domainErrors'",
      "from 'drizzle-orm'",
    ]) {
      expect(domain).not.toContain(forbiddenImport)
    }

    expect(existsSync(resolve(sourceRoot, 'services/resourceAccessPolicy.ts'))).toBe(false)
    // RFC-466: the services/resourceAcl compatibility facade is retired — its consumers take resource-catalog's own
    // contracts — so no facade is left that could hold ACL implementation.
    expect(existsSync(resolve(sourceRoot, 'services/resourceAcl.ts'))).toBe(false)
    expect(existsSync(resolve(sourceRoot, 'services/resourceAclIdentityPersistence.ts'))).toBe(
      false,
    )
    const digitalEmployeeCommands = readFileSync(
      resolve(sourceRoot, 'modules/digital-employee/public/commands.ts'),
      'utf8',
    )
    const integrationParticipants = readFileSync(
      resolve(sourceRoot, 'modules/integration/public/participants.ts'),
      'utf8',
    )
    expect(digitalEmployeeCommands).not.toContain(
      'createDigitalEmployeeResourceCatalogAclProviders',
    )
    expect(integrationParticipants).not.toContain(
      'createDevelopmentAdapterResourceCatalogAclProvider',
    )
    const application = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/application/resourceAcl.ts'),
      'utf8',
    )
    expect(application).not.toContain("from '@/ws/")
    expect(application).not.toContain("from '@/platform/websocket/")

    const applicationInfrastructureImports = sources
      .filter(({ path }) => path.includes('/modules/resource-catalog/application/'))
      .flatMap(({ path, source }) =>
        [
          ...source.matchAll(
            /(?:\bfrom\s+|\bimport\s*\(\s*)['"]([^'"]*\/infrastructure\/[^'"]*)['"]/g,
          ),
        ].map((match) => `${path}: ${match[1]}`),
      )
    expect(applicationInfrastructureImports).toEqual([])

    const composition = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/resourceAcl.ts'),
      'utf8',
    )
    expect(composition).toContain('createResourceAuthorizationApplication(')
    expect(composition).toContain('createResourceGrantReadPort(db)')
    expect(composition).toContain('createResourceAclApplication<AclResourceType>({')
    // RFC-359 W4-D23c：分叉没有了——读 / 写端口各只剩中立的一份。带同步 after-write 钩子的
    // SQLite 专属装配（连同它背后 334 行的 sqliteResourceAclRepository.ts）已退役：它最后一个
    // 生产调用方在 W4-D16 就改走中立 lifecycle 了。
    // RFC-659: both ports take identity-access's account reads (the caller's binding).
    // RFC-667: the per-call helpers serve the catalog's own tables only (no contributed type, so no owners).
    expect(composition).toContain('mutation: createResourceAclMutationPort(db, accounts, null)')
    expect(composition).toContain('read: createResourceAclReadPort(db, accounts, null)')
    expect(composition).not.toContain('createSqliteResourceAclMutationPort')
    expect(composition).not.toContain('createSqliteResourceAclReadPort')
    expect(composition).toContain('export function composeProviderResourceAclOperationApplication<')
    expect(composition).not.toContain('withSqliteResourceAclMutation')
    expect(composition).not.toContain('getAclResourceAccessRowInTx')

    const providerAclStart = composition.indexOf(
      'export function composeProviderResourceAclOperationApplication<',
    )
    const providerAclEnd = composition.indexOf(
      '/** Owner composition for the classic-six descriptor-backed ACL operations. */',
      providerAclStart,
    )
    const providerAcl = composition.slice(providerAclStart, providerAclEnd)
    expect(providerAcl).toContain('input.authorization.canViewResource')
    expect(providerAcl).toContain('input.acl.getResourceAcl')
    expect(providerAcl).not.toContain('input.db')
    expect(providerAcl).not.toContain('createSqlite')
  })

  test('Intent selector and dump share one paged actor-visible catalog owner', () => {
    const sourceRoot = resolve(import.meta.dir, '../src')
    const selector = readFileSync(
      resolve(sourceRoot, 'modules/intent/application/resourceCatalog.ts'),
      'utf8',
    )
    const dump = readFileSync(
      resolve(sourceRoot, 'modules/intent/application/dumpBuilder.ts'),
      'utf8',
    )
    const catalog = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/infrastructure/catalogQuery.ts'),
      'utf8',
    )

    for (const duplicateLoader of [
      'listAgents(',
      'listSkills(',
      'listMcps(',
      'listPlugins(',
      'listWorkflows(',
      'listWorkgroups(',
      'filterVisibleRows(',
    ]) {
      expect(selector).not.toContain(duplicateLoader)
      expect(dump).not.toContain(duplicateLoader)
    }
    expect(selector).toContain('listAllVisibleResourceSummaries')
    expect(dump).toContain('listAllVisibleResourceSummaries')
    expect(selector).toContain('ResourceCatalogQuery')
    expect(dump).toContain('IntentResourceCatalogBinding')
    expect(catalog).toContain('visibleRowsCondition')
    expect(catalog).toContain('.limit(query.limit)')
    for (const kind of ['agent', 'skill', 'mcp', 'plugin', 'workflow', 'workgroup']) {
      expect(catalog).toContain(`case '${kind}':`)
    }
    // RFC-359 W4-B2：游标分页只属于 application（listAllVisibleResourceSummaries）；provider 中立的
    // catalogQuery.ts 只出单页（`.limit(query.limit)` + after 游标谓词），不再各自带一份全量翻页便捷函数。
    expect(
      readFileSync(
        resolve(sourceRoot, 'modules/resource-catalog/application/resourceCatalogQuery.ts'),
        'utf8',
      ),
    ).toContain('nextCursor')
    expect(catalog).toContain('afterCondition(')
    expect(catalog).not.toContain("from '@/services/")
  })

  test('T4d memory scope authorization consumes the named participant through exact pairs', () => {
    const sourceRoot = resolve(import.meta.dir, '../src')
    const memory = readFileSync(
      resolve(sourceRoot, 'modules/memory/infrastructure/memoryCatalogOperations.ts'),
      'utf8',
    )
    const memoryRoute = readFileSync(
      resolve(sourceRoot, 'modules/memory/inbound/http/memoryRoutes.ts'),
      'utf8',
    )
    const overviewRoute = readFileSync(
      resolve(sourceRoot, 'modules/system-operations/inbound/http/overviewRoutes.ts'),
      'utf8',
    )
    const fusionRoute = readFileSync(
      resolve(sourceRoot, 'modules/knowledge-evolution/inbound/http/fusionRoutes.ts'),
      'utf8',
    )
    // RFC-650: the gates live in runtime-management's channel table; the frame ctx in the platform registry.
    const wsRegistry = readFileSync(
      resolve(sourceRoot, 'modules/runtime-management/infrastructure/realtimeWebSocketChannels.ts'),
      'utf8',
    )
    const wsMachinery = readFileSync(resolve(sourceRoot, 'platform/websocket/registry.ts'), 'utf8')
    const realtimeAccess = readFileSync(
      resolve(sourceRoot, 'modules/runtime-management/application/realtimeChannelAccess.ts'),
      'utf8',
    )
    const composition = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/resourceScopeAuthorization.ts'),
      'utf8',
    )
    // RFC-359 W4-D4：memory 经 resource-catalog 的中立 participant 拿 scope 访问档——事务句柄 + exact pair 一起交过去。
    expect(memory).toContain('MemoryResourceScopeAccessParticipant')
    expect(memory).toContain('participant.accessOf(tx, authority, ref)')
    expect(memory).toContain("scope.scopeType === 'repo'")
    expect(memory).toContain("scope.scopeType === 'repo_group'")
    expect(memory).toContain("scope.scopeType === 'global'")
    for (const forbidden of [
      'agents as agentsTable',
      'workflows as workflowsTable',
      'canEditResourceInTx',
      'canViewResourceInTx',
      'filterVisibleRows',
      'loadScopeAclRow',
    ]) {
      expect(memory).not.toContain(forbidden)
    }

    expect(composition).toContain('composeResourceScopeAccessParticipant')
    expect(composition).toContain('createResourceScopeAccessParticipant(resourceScopeAccessReads)')
    expect(wsRegistry).not.toContain('modules/resource-catalog/composition/resourceAcl')
    expect(wsRegistry).toContain('channels: RealtimeChannelAccess')
    expect(wsRegistry).toContain('channels.canViewMemory(')
    expect(wsRegistry).toContain('channels.canViewStoredMemory(')
    expect(wsMachinery).toContain('authority: ws.data.authority')
    expect(realtimeAccess).toContain('policy.memoryVisibility.canViewMemory(')
    // RFC-640: the request authority is the injected binding's own method (no helper imported as a value).
    expect(memoryRoute).toContain(
      'identityAccess.directAuthority.authorityForLegacyProjection(actor)',
    )
    expect(overviewRoute).toContain(
      'authorization.directAuthority.authorityForLegacyProjection(actor)',
    )
    expect(fusionRoute).toContain('deps.directAuthority.authorityForLegacyProjection(actor)')
    expect(fusionRoute).toContain('readonly operations: FusionOperations')
    expect(fusionRoute).not.toMatch(/\bDbClient\b|PostgresqlDatabaseClient/)

    const resolveContext = memory.indexOf('contexts.resolveCommandContext(context)')
    // RFC-352 T4 之后调用多了一个 participant 参数、被 prettier 拆成多行，
    // 因此改用「函数名 + 该次调用绑定的 authority 变量」这对锚点来定位。
    // 本断言锁的语义没变：**第二道 scope gate 必须排在 actor 刷新之后**——
    // 刷新前后各验一次，才挡得住「读完权限到写入之间权限被改」的窗口。
    // RFC-359 W4-D4：目录合一后 gate 是 `assertManageable({ …, authority, side: 'current' })`，
    // actor 刷新是 `currentActor(tx, principal)`；锚点随之改名，语义不变。
    const gateWith = (authorityVar: string, from: number): number => {
      let cursor = memory.indexOf('assertManageable({', from)
      while (cursor >= 0) {
        const call = memory.slice(cursor, cursor + 240)
        if (call.includes(authorityVar) && call.includes("side: 'current'")) return cursor
        cursor = memory.indexOf('assertManageable({', cursor + 1)
      }
      return -1
    }
    const firstScopeGate = gateWith('\n          authority,\n', resolveContext)
    const refreshActor = memory.indexOf(
      // RFC-659: the re-read takes identity-access's account reads; the anchor keeps its meaning.
      'const refreshedActor = await currentActor(tx, input.accounts, principal)',
      firstScopeGate + 1,
    )
    const secondScopeGate = gateWith('authority: refreshedAuthority,', refreshActor)
    expect(resolveContext).toBeGreaterThanOrEqual(0)
    expect(firstScopeGate).toBeGreaterThan(resolveContext)
    expect(refreshActor).toBeGreaterThan(firstScopeGate)
    expect(secondScopeGate).toBeGreaterThan(refreshActor)
  })

  // RFC-359 —— 两台 apply 引擎合一之后这条判据整体挪到**生产在用的那一份**上：引擎从
  // `sqliteIntentApplyOperations.ts` 换成 `intentApplyEngine.ts`，适配器从
  // `legacyIntentApplyResourceParticipants.ts` 换成 `intentApplyResourceParticipants.ts`
  // + `intentApplyResourcePorts.ts`，`legacyIntentApplyResourceDependencies.ts`
  // 那张依赖表随之消失（现行绑定的依赖由 ports 工厂闭包持有）。**锁的东西一条没变**：
  // 次序、不许回到 `services/*` 的老写点、authority 同一性、路由只消费窄端口。
  test('T4b Intent apply consumes one exact authority pair and one in-tx participant', () => {
    const sourceRoot = resolve(import.meta.dir, '../src')
    const engine = readFileSync(
      resolve(sourceRoot, 'modules/intent/infrastructure/intentApplyEngine.ts'),
      'utf8',
    )
    const route = readFileSync(
      resolve(sourceRoot, 'modules/intent/inbound/http/intentSessionRoutes.ts'),
      'utf8',
    )
    const composition = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/intentApply.ts'),
      'utf8',
    )
    const adapter = readFileSync(
      resolve(
        sourceRoot,
        'modules/resource-catalog/infrastructure/aggregateAdapters/intentApplyResourceParticipants.ts',
      ),
      'utf8',
    )
    const ports = readFileSync(
      resolve(
        sourceRoot,
        'modules/resource-catalog/infrastructure/aggregateAdapters/intentApplyResourcePorts.ts',
      ),
      'utf8',
    )

    const prepare = engine.indexOf('await resourceSession.prepare(plan, {')
    const prestage = engine.indexOf(
      'for (const plan of plans) await resourceSession.prestage(plan, { recordArtifact })',
    )
    const bigTransaction = engine.indexOf('async commit(transaction, journalId, { bundle, plans })')
    const mechanism = readFileSync(
      resolve(sourceRoot, 'platform/atomic-apply/stateMachine.ts'),
      'utf8',
    )
    const prepareHook = mechanism.indexOf('await command.prepare(')
    const transaction = mechanism.indexOf('const result = await journal.transaction(')
    const domainCommit = mechanism.indexOf('await command.commit(tx, journalId, prepared)')
    expect(prepareHook).toBeGreaterThanOrEqual(0)
    expect(transaction).toBeGreaterThan(prepareHook)
    expect(domainCommit).toBeGreaterThan(transaction)
    const participant = engine.indexOf('const attempt = resourceSession.createTransactionAttempt(')
    const authorize = engine.indexOf(
      'await attempt.participant.authorizeAndCommit(authority, plan)',
    )
    expect(prepare).toBeGreaterThanOrEqual(0)
    expect(prestage).toBeGreaterThan(prepare)
    expect(bigTransaction).toBeGreaterThan(prestage)
    expect(participant).toBeGreaterThan(bigTransaction)
    expect(authorize).toBeGreaterThan(participant)

    for (const legacyWriter of [
      "@/services/agent'",
      "@/services/mcp'",
      "@/services/plugin'",
      "@/services/skill'",
      "@/services/skillVersion'",
      "@/services/workflow'",
      "@/services/workgroups'",
    ]) {
      expect(engine).not.toContain(legacyWriter)
      expect(adapter).not.toContain(legacyWriter)
      expect(ports).not.toContain(legacyWriter)
    }
    // 提交臂直接落在 RC 自己的表上（drizzle schema），不经任何 `services/*` 门面。
    expect(ports).toContain("from '@/platform/persistence/sessionTables'")
    expect(ports).toContain('tablesOf(transaction)')
    expect(adapter).toContain('authority !== options.authority')
    expect(adapter).toContain("throw new Error('foreign-postgresql-intent-apply-authority')")
    expect(composition).toContain('composeIntentApplyResourceBinding')
    expect(composition).toContain('createIntentApplyResourceSession')

    expect(route).toContain('export interface IntentSessionRouteDependencies')
    expect(route).not.toContain('AppDeps')
    expect(route).toContain('deps.directAuthority.authorityForLegacyProjection(actor)')
    expect(route).toContain('const receipt = await deps.intentApply.apply({')
    // RFC-359 AC-12：原判据写的是 `'createIntentApplyResourceSession(\n'`——它锁的其实是
    // **prettier 的折行**，不是契约。标识符去掉 `Postgresql` 前缀后短了 10 个字符，整行放得下
    // 100 列，prettier 就把参数收成一行，判据随之变红，而契约一个字没改。
    // 改成剥掉空白后比对**实参表**：锁的是「三个实参、按这个顺序」，对折行免疫且比原判据更强。
    expect(composition.replace(/\s+/g, '')).toContain(
      'createIntentApplyResourceSession(options,input.aclIdentities,factory.create(options))',
    )
  })

  test('T4c integration triggers consume five snapshots through exact direct and delegated pairs', () => {
    const sourceRoot = resolve(import.meta.dir, '../src')
    const publicParticipant = readFileSync(
      resolve(sourceRoot, 'modules/digital-employee/public/participants.ts'),
      'utf8',
    )
    const digitalEmployeeAdapter = readFileSync(
      resolve(
        sourceRoot,
        'modules/digital-employee/application/adapters/integration-trigger-resource-adapter.ts',
      ),
      'utf8',
    )
    const composition = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/integrationTrigger.ts'),
      'utf8',
    )
    const adapter = readFileSync(
      resolve(
        sourceRoot,
        'modules/resource-catalog/infrastructure/aggregateAdapters/integrationTriggerResourceSnapshots.ts',
      ),
      'utf8',
    )
    const schedules = readFileSync(
      resolve(sourceRoot, 'modules/integration/application/scheduledTasks.ts'),
      'utf8',
    )
    const triggerValidation = readFileSync(
      resolve(sourceRoot, 'modules/integration/application/webhookAdmission.ts'),
      'utf8',
    )
    const scheduledPersistence = readFileSync(
      resolve(sourceRoot, 'modules/integration/infrastructure/scheduledTaskPersistence.ts'),
      'utf8',
    )
    const webhookDispatch = readFileSync(
      resolve(sourceRoot, 'modules/integration/application/webhookDispatch.ts'),
      'utf8',
    )
    const eventAutomationContext = readFileSync(
      resolve(
        sourceRoot,
        'modules/identity-access/application/adapters/event-automation-adapter.ts',
      ),
      'utf8',
    )
    const scheduledRoute = readFileSync(
      resolve(sourceRoot, 'modules/integration/inbound/http/scheduledTaskRoutes.ts'),
      'utf8',
    )
    const webhookRoute = readFileSync(
      resolve(sourceRoot, 'modules/integration/inbound/http/webhookTriggerRoutes.ts'),
      'utf8',
    )

    expect(publicParticipant).toContain('DigitalEmployeeIntegrationTriggerParticipant')
    expect(publicParticipant).toContain("'digital-employee-integration-trigger-participant'")
    expect(publicParticipant).toContain('readonly archivedAt: number | null')
    expect(digitalEmployeeAdapter).toContain('trustedIntegrationTriggerParticipants')
    expect(digitalEmployeeAdapter).toContain('Object.freeze({')

    expect(composition).toContain('IntegrationTriggerResourceAuthorityPair')
    expect(composition).toContain('inTransaction(')
    expect(composition).toContain('authority: pair.authority')
    expect(composition).toContain('actor: pair.actor')
    // RFC-359 W4-D1：快照读取器一份实现两个 provider 共用，五种请求在同一个 loadOne 里按 kind 分派。
    expect(composition).toContain('createIntegrationTriggerResourceSnapshotReader(')
    for (const variant of [
      "request.kind === 'scheduled-workflow'",
      "request.kind === 'webhook-workflow'",
      "request.kind === 'scheduled-agent'",
      "request.kind === 'scheduled-workgroup'",
      "kind: 'webhook-digital-employee'",
    ]) {
      expect(adapter).toContain(variant)
    }
    // 数字员工侧只以 public 的数据型参与者类型出现（type import），不得触及其 infrastructure 或 services。
    for (const legacyImport of ['@/services/', '@/modules/digital-employee/infrastructure/']) {
      expect(adapter).not.toContain(legacyImport)
    }

    const employeeIdentity = adapter.indexOf(
      'input.digitalEmployees.loadIdentity(request.employeeDefinitionId)',
    )
    const employeeAcl = adapter.indexOf(
      "canView(input.transaction, actor, 'digital_employee'",
      employeeIdentity,
    )
    const employeeContent = adapter.indexOf(
      'input.digitalEmployees.loadCurrentSnapshot(request.employeeDefinitionId)',
      employeeAcl,
    )
    expect(employeeIdentity).toBeGreaterThanOrEqual(0)
    expect(employeeAcl).toBeGreaterThan(employeeIdentity)
    expect(employeeContent).toBeGreaterThan(employeeAcl)

    expect(schedules).toContain("kind: 'scheduled-workflow'")
    expect(schedules).toContain("kind: 'scheduled-agent'")
    expect(schedules).toContain("kind: 'scheduled-workgroup'")
    expect(schedules).toContain('identityAccess.delegatedRequests.forSchedule({')
    expect(webhookDispatch).toContain('deps.identityAccess.delegatedRequests.forWebhook({')
    expect(webhookDispatch).not.toContain('resolveEventTargetAuthority')
    expect(eventAutomationContext).toContain('delegatedRequests.forEventAutomation(input)')
    // RFC-642: the shared buildActor retired; memory's actorFromAccount is the one composition left.
    expect(webhookDispatch).not.toMatch(/\b(?:buildActor|actorFromAccount)\(/)
    expect(triggerValidation).toContain("kind: 'webhook-workflow'")
    expect(triggerValidation).toContain("kind: 'webhook-digital-employee'")
    expect(scheduledPersistence).toContain("from '@/modules/resource-catalog/public/types'")
    expect(scheduledPersistence).toContain('IntegrationTriggerTransactionLoader')
    expect(scheduledPersistence).toContain(
      'resources.loadAuthorized(tx, input.authority, [input.request])',
    )

    for (const route of [scheduledRoute, webhookRoute]) {
      expect(route).toContain('.directAuthority.authorityForLegacyProjection(')
      expect(route).toContain('integrationTriggerResources')
    }
    expect(composition).toContain('digitalEmployees,')
  })

  test('T4a task execution consumes one authority-bound snapshot session without legacy reads', () => {
    const sourceRoot = resolve(import.meta.dir, '../src')
    const publicParticipants = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/public/participants.ts'),
      'utf8',
    )
    const publicTypes = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/public/types.ts'),
      'utf8',
    )
    const composition = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/taskExecution.ts'),
      'utf8',
    )
    const adapter = readFileSync(
      resolve(
        sourceRoot,
        'modules/resource-catalog/infrastructure/aggregateAdapters/taskExecutionResourceSnapshots.ts',
      ),
      'utf8',
    )
    const dependencies = readFileSync(
      // RFC-492: the policy bundle is assembled by bootstrap.
      resolve(sourceRoot, 'bootstrap/taskExecutionResourceDependencies.ts'),
      'utf8',
    )
    const resources = readFileSync(
      resolve(sourceRoot, 'modules/task-execution/infrastructure/taskExecutionResources.ts'),
      'utf8',
    )
    // RFC-469: the one-line closure freeze moved into its only caller, `services/task.ts`; RFC-478: with that caller (the
    // workflow sync preview) into task-execution `application/workflowSyncPreviewQuery.ts`. Its body is the one direct
    // `freezeCallClosure(` call that file may make (`CLOSURE_FREEZE_BODY` below).
    const task = readFileSync(
      resolve(sourceRoot, 'modules/task-execution/application/workflowSyncPreviewQuery.ts'),
      'utf8',
    )
    const CLOSURE_FREEZE_BODY =
      'resourceAuthority.resources.freezeCallClosure(resourceAuthority, root)'
    const taskRoute = readFileSync(
      resolve(sourceRoot, 'modules/task-execution/inbound/http/taskRoutes.ts'),
      'utf8',
    )
    // RFC-359 AC-1（plan §5hn 批次二 ⑥⑦）改锚：`services/multipartTaskStart.ts` 整份删除，
    // multipart 编排与 PostgreSQL 共用一份（`launchMultipartTask`，在这个文件里）。
    // RFC-682: it moved to task-execution's application with the other task route read use cases.
    const multipart = readFileSync(
      resolve(sourceRoot, 'modules/task-execution/application/taskRoutes/taskRouteQueries.ts'),
      'utf8',
    )
    const schedules = readFileSync(
      resolve(sourceRoot, 'modules/integration/application/scheduledTasks.ts'),
      'utf8',
    )
    const webhook = readFileSync(
      resolve(sourceRoot, 'modules/integration/application/webhookDispatch.ts'),
      'utf8',
    )
    const wrapper = readFileSync(
      resolve(sourceRoot, 'modules/task-execution/composition/wrapperMechanics.ts'),
      'utf8',
    )
    const wrapperData = readFileSync(
      resolve(sourceRoot, 'modules/task-execution/application/ports/wrapperData.ts'),
      'utf8',
    )
    const fanout = readFileSync(
      resolve(sourceRoot, 'modules/task-execution/engine/wrapper/fanoutStrategy.ts'),
      'utf8',
    )
    // RFC-420: the fan-out hydration and the source-port-kind read moved out of the two bindings.
    const fanoutAgentResolution = readFileSync(
      resolve(sourceRoot, 'modules/task-execution/application/fanoutAgentResolution.ts'),
      'utf8',
    )
    // RFC-412: the commit&push tail moved into task-execution (engine body + composition binding).
    const scheduler = [
      'modules/task-execution/engine/node/commit-push/runCommitPush.ts',
      'modules/task-execution/composition/commitPushBinding.ts',
    ]
      .map((path) => readFileSync(resolve(sourceRoot, path), 'utf8'))
      .join('\n')
    // RFC-402: the merge-conflict agent's injection is bound where the shared resolver is composed.
    const mergeResolution = readFileSync(
      resolve(sourceRoot, 'modules/task-execution/composition/mergeConflictResolution.ts'),
      'utf8',
    )
    const identity = readFileSync(
      resolve(sourceRoot, 'modules/identity-access/application/operationContext.ts'),
      'utf8',
    )
    // RFC-359 W4-D27：绑定只剩一份，两个 bootstrap 共用。
    const binding = readFileSync(
      resolve(
        sourceRoot,
        'modules/task-execution/infrastructure/taskExecutionResourceSnapshots.ts',
      ),
      'utf8',
    )
    const postgresqlLaunch = readFileSync(
      resolve(sourceRoot, 'modules/task-execution/application/launch/taskRouteLaunchOperations.ts'),
      'utf8',
    )

    expect(publicParticipants).toContain('TaskExecutionResourceSnapshotInTx')
    for (const kind of ['workflow-launch', 'agent-injection', 'call-workflow', 'call-workgroup']) {
      expect(publicTypes).toContain(`kind: '${kind}'`)
    }
    expect(composition).toContain('composeTaskExecutionResourceBinding')
    expect(composition).toContain('createTaskExecutionResourceSnapshotInTx(')
    expect(adapter).toContain('authority !== options.authority')
    expect(adapter).toContain("throw new Error('foreign-task-execution-authority')")
    expect(adapter).not.toContain("from '@/services/")
    expect(dependencies).not.toContain("from '@/services/resourceAcl'")
    expect(resources).not.toContain('modules/resource-catalog/composition')
    expect(resources).toContain('createTaskExecutionResourceSession')
    expect(task).not.toContain('participant.loadAuthorized')
    expect(task).toContain(CLOSURE_FREEZE_BODY)
    expect(binding).toContain("from '@/modules/resource-catalog/public/participants'")
    expect(binding).toContain('participant.loadAuthorized(pair.authority, requests)')
    expect(binding).toContain('TaskExecutionResourceSnapshotInTx')
    expect(binding).toContain('const participant = factory.inTransaction(tx, pair)')
    // 闭包冻结只剩异步一份（与同步版逐语句同构），事务走中立只读快照。
    expect(binding).toContain('freezeTaskExecutionCallClosureAsync(')
    expect(binding).toContain('session.snapshotRead(')
    for (const retired of [
      'modules/task-execution/infrastructure/sqliteTaskExecutionResourceSnapshots.ts',
      'modules/task-execution/infrastructure/postgresqlTaskExecutionResourceSnapshots.ts',
      'modules/resource-catalog/infrastructure/aggregateAdapters/postgresqlTaskExecutionResourceSnapshots.ts',
      'modules/resource-catalog/infrastructure/aggregateAdapters/legacyTaskExecutionResourceSnapshots.ts',
    ]) {
      expect(() => readFileSync(resolve(sourceRoot, retired), 'utf8')).toThrow()
    }

    expect(task).toContain('freezeTaskExecutionCallClosure(')
    // Outside the merged helper's one body, the launch path never calls `freezeCallClosure(` itself
    // (a second copy of the body would survive the single `replace` and fail here too).
    expect(task.replace(CLOSURE_FREEZE_BODY, '')).not.toContain('freezeCallClosure(')
    expect(taskRoute).not.toContain('modules/identity-access/composition')
    expect(taskRoute).not.toContain('modules/resource-catalog/composition/taskExecution')
    expect(multipart).not.toContain('modules/identity-access/composition')
    expect(multipart).not.toContain('modules/resource-catalog/composition/taskExecution')
    expect(taskRoute).toContain('readonly operations: TaskRouteOperations')
    expect(postgresqlLaunch).toContain('resources: dependencies.resourceAuthorityFor(actor)')
    expect(schedules).toContain('resourceAuthority.taskExecutionResources.freezeCallClosure(')
    expect(webhook).toContain('const taskExecutionAuthority = Object.freeze({')
    expect(webhook).toContain('taskExecutionAuthority,')

    // RFC-405: the agent body reads its injection through the agent binding.
    // RFC-406: nodeMechanics.ts is gone; the workgroup host body arrives with LEAF_NODE_SOURCES.
    const execution = `${wrapper}\n${scheduler}\n${mergeResolution}\n${LEAF_NODE_SOURCES.join('\n')}\n${AGENT_BINDING_SOURCE}`
    for (const legacyResourceImport of [
      "@/services/agent'",
      "@/services/mcp'",
      "@/services/plugin'",
      "@/services/skill'",
      "@/services/workflow'",
      "@/services/workgroups'",
      "@/services/execution/resolveInjection'",
    ]) {
      expect(execution).not.toContain(legacyResourceImport)
    }
    // RFC-354 (schema v6): +1 — a fan-out reads its shard source's declared
    // output kind from the source agent (`sourcePortKindOf`).
    // RFC-407: the fan-out shard / aggregator reads go through the agent binding's one
    // `resources.injection` delegate like the agent body, and the source-port kind read
    // (`sourcePortKindOf`) moved into the binding — four literals, three port readers.
    // RFC-420: the hydration and the source-port kind read are application/fanoutAgentResolution.ts on
    // the agent binding's second delegate — three literals, three port readers, two resolution readers.
    const literalReads = execution.split('taskExecutionResources.injection(').length - 1
    const bindingReaders = execution.split('ports.resources.injection(').length - 1
    const resolutionReaders = fanoutAgentResolution.split('await resources.injection(').length - 1
    expect(literalReads).toBe(3)
    expect(bindingReaders).toBe(3)
    expect(resolutionReaders).toBe(2)
    expect(literalReads - 2 + bindingReaders + resolutionReaders).toBe(6)
    expect(execution.split('resolveSyntheticTaskAgentInjection(').length - 1).toBe(3)
    // RFC-406: the host's orchestrator / catalog choice is the agent binding's `hostInjection`.
    expect(AGENT_BINDING_SOURCE).toContain('agent.id === ORCHESTRATOR_AGENT_ID')
    expect(wrapperData).toContain('WrapperFanoutAgentResolution')
    expect(fanoutAgentResolution.split("return resolution.kind === 'ok'").length - 1).toBe(2)
    expect(wrapper).toContain('resolveFanoutAgent(agentResolutionResources(state), node)')
    expect(fanout).toContain('agentFailures.get(innerAgentId)')
    expect(fanout).toContain('agentFailures.get(aggregatorKey)')
    expect(fanout.indexOf('if (items.length === 0)')).toBeLessThan(
      fanout.indexOf('agentFailures.get(innerAgentId)'),
    )
    expect(identity).toContain('forTaskExecution(input:')
    expect(taskRoute).toContain('task-route-operations-not-composed')
  })

  test('T5-M/T8 descriptor-backed HTTP and MCP bindings execute the owned aggregate', () => {
    const sourceRoot = resolve(import.meta.dir, '../src')
    const route = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/inbound/http/mcpRoutes.ts'),
      'utf8',
    )
    const application = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/application/mcps/mcpApplication.ts'),
      'utf8',
    )
    const repository = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/infrastructure/mcpRepository.ts'),
      'utf8',
    )
    const persistence = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/infrastructure/mcpPersistence.ts'),
      'utf8',
    )
    const composition = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/mcpOperations.ts'),
      'utf8',
    )
    const operations = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/catalogOperationDescriptors.ts'),
      'utf8',
    )
    // RFC-672: the MCP resource kinds bind the catalog's descriptor operations through refs declared next to the routes.
    const mcpBindings = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/inbound/http/operationRefs.ts'),
      'utf8',
    )
    const routeDispatcher = readFileSync(
      resolve(import.meta.dir, 'helpers/routeOperationDispatcher.ts'),
      'utf8',
    )

    expect(route).not.toContain("from '@/services/mcp'")
    expect(route).not.toContain('AppDeps')
    expect(route).toContain('McpOperationDescriptors')
    expect(route).toContain(
      "import type { McpQueries } from '@/modules/resource-catalog/public/queries'",
    )
    // RFC-448: the closed ACL identity port is consumed by the probe use cases that
    // moved out of the route; the route no longer takes it.
    const probeOperations = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/application/mcps/probeOperations.ts'),
      'utf8',
    )
    expect(probeOperations).toContain('McpAclIdentityParticipant')
    expect(route).not.toContain('McpAclIdentityParticipant')
    expect(route).not.toContain('mountAclEndpoints')
    for (const consumer of [
      'descriptor: operations.create',
      'descriptor: operations.update',
      'descriptor: operations.delete',
      'descriptor: operations.rename',
      'descriptor: operations.list',
      'descriptor: operations.get',
      'descriptor: operations.getAcl',
      'descriptor: operations.updateAcl',
      'queries.get(',
    ]) {
      expect(route).toContain(consumer)
    }
    // RFC-448: the probe list / read / probe handlers moved into the probe use cases,
    // which now consume the visible-list query and the ACL identity port.
    for (const consumer of ['queries.list(', 'queries.get(', 'aclIdentity.load(']) {
      expect(probeOperations).toContain(consumer)
    }
    expect(application).toContain('coordinator.runExclusive')
    expect(application).toContain('requireResourceEdit')
    expect(application).toContain('requireResourceGovern')
    expect(application).not.toContain("from '@/platform/persistence/sqlite/")
    expect(application).not.toContain('/infrastructure/')
    // RFC-359 W4-D16：MCP 仓库只有一份中立实现（统一 serializable 事务），不再有 dbTxSync 的 SQLite 兼容岛。
    expect(repository).toContain('runResourceCatalogTransaction(')
    expect(repository).toContain('createAgentMcpReferenceLookup(transaction).find(mutation.id)')
    expect(repository).toContain("from './mcpPersistence'")
    expect(persistence).toContain("import { sha256Hex } from '@/platform/contracts/hash'")
    expect(repository).not.toContain("createHash('sha256')")
    expect(repository).not.toContain("from '@/services/")
    expect(repository).not.toMatch(/PostgresqlDatabaseClient|\bDbClient\b|dbTxSync/)
    expect(composition).toContain('createMcpRepository({')
    expect(composition).toContain('createMcpApplication')
    expect(composition).toContain('composeProviderResourceAclOperationApplication')
    expect(composition).not.toContain('createSqliteMcpRepository')
    for (const operationId of [
      'mcp-catalog.list-mcps.v1',
      'mcp-catalog.get-mcp.v1',
      'mcp-catalog.create-mcp.v1',
      'mcp-catalog.update-mcp.v1',
      'mcp-catalog.delete-mcp.v1',
    ]) {
      expect(operations).toContain(operationId)
      expect(mcpBindings).toContain(operationId)
    }
    expect(operations).toContain('mcp-catalog.rename-mcp.v1')
    // RFC-392: both providers pass the app and identity runtime from the single graph entry.
    expect(routeDispatcher).toContain('const { app, identityAccess } = input')
    expect(routeDispatcher).toMatch(
      /input:\s*\{\s*readonly app: Hono\s+readonly identityAccess: IdentityAccessRuntime\s*\}/,
    )
    expect(routeDispatcher).not.toContain('AppDeps')
    expect(routeDispatcher).not.toContain('createIdentityAccessRuntime')
    expect(routeDispatcher).toContain('admitTestDirectAuthority(')
    expect(routeDispatcher).toContain('createBoundOperationInvoker(app, identity.actor)')
    expect(routeDispatcher).not.toContain('mcpTestOperationActor(actor)')
  })

  test('T5-P/T8 descriptor-backed HTTP binding executes the owned aggregate', () => {
    const sourceRoot = resolve(import.meta.dir, '../src')
    const route = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/inbound/http/pluginRoutes.ts'),
      'utf8',
    )
    const application = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/application/plugins/pluginApplication.ts'),
      'utf8',
    )
    const repository = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/infrastructure/pluginRepository.ts'),
      'utf8',
    )
    const persistence = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/infrastructure/pluginPersistence.ts'),
      'utf8',
    )
    const composition = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/pluginOperations.ts'),
      'utf8',
    )
    const operations = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/catalogOperationDescriptors.ts'),
      'utf8',
    )
    // RFC-672: the MCP resource kinds bind the catalog's descriptor operations through refs declared next to the routes.
    const mcpBindings = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/inbound/http/operationRefs.ts'),
      'utf8',
    )

    expect(route).not.toContain("from '@/services/plugin'")
    expect(route).not.toContain("from '@/services/pluginInstaller'")
    expect(route).not.toContain('AppDeps')
    expect(route).toContain('PluginOperationDescriptors')
    expect(route).toContain('PluginQueries')
    expect(route).not.toContain('PluginAclIdentityParticipant')
    expect(route).not.toContain('mountAclEndpoints')
    for (const consumer of [
      'descriptor: operations.create',
      'descriptor: operations.update',
      'descriptor: operations.delete',
      'descriptor: operations.rename',
      'descriptor: operations.checkUpdate',
      'descriptor: operations.upgrade',
      'descriptor: operations.list',
      'descriptor: operations.get',
      'descriptor: operations.getAcl',
      'descriptor: operations.updateAcl',
      'queries.get(',
    ]) {
      expect(route).toContain(consumer)
    }
    expect(application).toContain('coordinator.runExclusive')
    expect(application).toContain('coordinator.runDeduplicatedOperation')
    expect(application).toContain('requireResourceEdit')
    expect(application).toContain('requireResourceGovern')
    expect(application).toContain('const commands = Object.freeze')
    expect(application).toContain('const updateCommands = Object.freeze')
    expect(application).toContain('Object.freeze({ commands, updateCommands, queries })')
    expect(application).not.toContain("from '@/platform/persistence/sqlite/")
    expect(application).not.toContain('/infrastructure/')
    expect(repository).toContain('runResourceCatalogTransaction')
    expect(repository).toContain('fullPluginRowWhere')
    expect(repository).toContain('createAgentPluginReferenceLookup(transaction).find(deletion.id)')
    expect(repository).toContain("from './pluginPersistence'")
    expect(persistence).toContain("import { sha256Hex } from '@/platform/contracts/hash'")
    expect(repository).not.toContain("createHash('sha256')")
    expect(repository).not.toContain("from '@/services/")
    expect(composition).toContain('createPluginRepository')
    expect(composition).toContain('createPluginApplication')
    expect(composition).toContain('composeProviderResourceAclOperationApplication')
    expect(composition).toContain(
      "import { createLocalPluginInstaller } from '../infrastructure/local/localPluginInstaller'",
    )
    // RFC-525: the installer is required; the composition no longer builds the local one.
    expect(composition).toContain('installer: input.installer,')
    expect(composition).not.toContain('?? createLocalPluginInstaller()')
    expect(composition).not.toContain("from '@/services/pluginInstaller'")
    expect(composition).toContain('application.commands')
    expect(composition).toContain('application.updateCommands')
    expect(operations).toContain('updateCommands.checkUpdate')
    expect(operations).toContain('updateCommands.upgrade')
    for (const operationId of [
      'plugin-catalog.list-plugins.v1',
      'plugin-catalog.get-plugin.v1',
      'plugin-catalog.create-plugin.v1',
      'plugin-catalog.update-plugin.v1',
      'plugin-catalog.delete-plugin.v1',
    ]) {
      expect(operations).toContain(operationId)
      expect(mcpBindings).toContain(operationId)
    }
    for (const operationId of [
      'plugin-catalog.rename-plugin.v1',
      'plugin-catalog.check-plugin-update.v1',
      'plugin-catalog.upgrade-plugin.v1',
    ]) {
      expect(operations).toContain(operationId)
    }
  })

  test('T5-WG active HTTP binding executes the owned aggregate', () => {
    const sourceRoot = resolve(import.meta.dir, '../src')
    // RFC-589: the workgroup HTTP binding moved into resource-catalog's inbound layer.
    const route = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/inbound/http/workgroupRoutes.ts'),
      'utf8',
    )
    const application = readFileSync(
      resolve(
        sourceRoot,
        'modules/resource-catalog/application/workgroups/workgroupApplication.ts',
      ),
      'utf8',
    )
    const repository = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/infrastructure/workgroupRepository.ts'),
      'utf8',
    )
    const persistence = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/infrastructure/workgroupPersistence.ts'),
      'utf8',
    )
    const composition = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/workgroupOperations.ts'),
      'utf8',
    )
    const operations = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/catalogOperationDescriptors.ts'),
      'utf8',
    )
    const publicTypes = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/public/types.ts'),
      'utf8',
    )
    // RFC-672: the MCP resource kinds bind the catalog's descriptor operations through refs declared next to the routes.
    const mcpBindings = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/inbound/http/operationRefs.ts'),
      'utf8',
    )

    expect(route).not.toContain("from '@/services/workgroups'")
    expect(route).toContain('WorkgroupOperationDescriptors')
    expect(route).toContain('WorkgroupQueries')
    expect(route).not.toContain('WorkgroupAclIdentityParticipant')
    expect(route).not.toContain('mountAclEndpoints')
    for (const consumer of [
      'descriptor: operations.create',
      'descriptor: operations.copy',
      'descriptor: operations.update',
      'descriptor: operations.delete',
      'descriptor: operations.rename',
      'descriptor: operations.list',
      'descriptor: operations.get',
      'descriptor: operations.getAcl',
      'descriptor: operations.updateAcl',
      'queries.get(',
    ]) {
      expect(route).toContain(consumer)
    }
    expect(publicTypes).not.toContain('readonly deletion: unknown')
    expect(publicTypes).toContain("readonly kind: 'json-body'")
    expect(publicTypes).toContain('readonly body: string')
    expect(route).not.toContain('DeleteWorkgroupSchema')
    expect(route).toContain('c.req.raw.text()')
    expect(route).toContain('deletion: {')
    expect(application).toContain('requireResourceEdit')
    expect(application).toContain('requireResourceGovern')
    expect(application).toContain('DeleteWorkgroupSchema.safeParse(body)')
    expect(application).toContain('const commands = Object.freeze')
    expect(application).toContain('const queries: WorkgroupQueries = Object.freeze')
    expect(application).not.toContain("from '@/platform/persistence/sqlite/")
    expect(application).not.toContain('/infrastructure/')
    expect(repository).toContain('runResourceCatalogTransaction')
    // RFC-401 A3b：成员 agent 的可用性判定随写入一起交给唯一的 workgroup 写入参与者。
    expect(repository).toContain('createWorkgroupMutationParticipant(')
    expect(
      readFileSync(
        resolve(
          sourceRoot,
          'modules/resource-catalog/infrastructure/workgroupMutationParticipant.ts',
        ),
        'utf8',
      ),
    ).toContain('assertAgentIdsUsableInTransaction')
    expect(repository).toContain('scheduledReferences')
    expect(repository).toContain("from './workgroupPersistence'")
    expect(repository).toContain('workgroupRevisionOf as revisionOf')
    expect(persistence).toContain("import { sha256Hex } from '@/platform/contracts/hash'")
    expect(repository).not.toContain("from '@/services/")
    expect(composition).toContain('createWorkgroupRepository')
    expect(composition).toContain('createWorkgroupApplication')
    expect(composition).toContain('composeProviderResourceAclOperationApplication')
    expect(operations).toContain('inputSchema: deleteWorkgroupInputSchema')
    expect(operations).toContain('deletion: jsonBodySubmissionSchema')

    const deleteCommandStart = application.indexOf('async delete(')
    const loadVisible = application.indexOf(
      'const current = await loadVisible(authority, input.id)',
      deleteCommandStart,
    )
    const requireGovern = application.indexOf(
      'await deps.access.requireResourceGovern(authority, current)',
      loadVisible,
    )
    const validateSubmission = application.indexOf(
      'parseDeleteWorkgroupSubmission(input.deletion)',
      requireGovern,
    )
    expect(deleteCommandStart).toBeGreaterThanOrEqual(0)
    expect(loadVisible).toBeGreaterThan(deleteCommandStart)
    expect(requireGovern).toBeGreaterThan(loadVisible)
    expect(validateSubmission).toBeGreaterThan(requireGovern)
    for (const operationId of [
      'workgroup-catalog.list-workgroups.v1',
      'workgroup-catalog.get-workgroup.v1',
      'workgroup-catalog.create-workgroup.v1',
      'workgroup-catalog.update-workgroup.v1',
      'workgroup-catalog.delete-workgroup.v1',
    ]) {
      expect(operations).toContain(operationId)
      expect(mcpBindings).toContain(operationId)
    }
    for (const operationId of [
      'workgroup-catalog.copy-workgroup.v1',
      'workgroup-catalog.rename-workgroup.v1',
    ]) {
      expect(operations).toContain(operationId)
    }
  })

  test('T5-A active HTTP binding executes the owned aggregate', () => {
    const sourceRoot = resolve(import.meta.dir, '../src')
    // RFC-589: the agent HTTP binding moved into resource-catalog's inbound layer.
    const route = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/inbound/http/agentRoutes.ts'),
      'utf8',
    )
    const application = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/application/agents/agentApplication.ts'),
      'utf8',
    )
    const repository = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/infrastructure/agentRepository.ts'),
      'utf8',
    )
    const composition = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/agentOperations.ts'),
      'utf8',
    )
    const operations = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/catalogOperationDescriptors.ts'),
      'utf8',
    )
    const publicTypes = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/public/types.ts'),
      'utf8',
    )
    // RFC-672: the MCP resource kinds bind the catalog's descriptor operations through refs declared next to the routes.
    const mcpBindings = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/inbound/http/operationRefs.ts'),
      'utf8',
    )

    expect(route).not.toContain("from '@/services/agent'")
    expect(route).toContain('AgentOperationDescriptors')
    expect(route).toContain('AgentQueries')
    expect(route).toContain('AgentReferenceQueries')
    expect(route).not.toContain('AgentAclIdentityParticipant')
    expect(route).not.toContain('mountAclEndpoints')
    for (const consumer of [
      'descriptor: operations.create',
      'descriptor: operations.update',
      'descriptor: operations.delete',
      'descriptor: operations.rename',
      'descriptor: operations.list',
      'descriptor: operations.get',
      'descriptor: operations.getAcl',
      'descriptor: operations.updateAcl',
      'referenceQueries.labels(',
    ]) {
      expect(route).toContain(consumer)
    }
    expect(publicTypes).not.toContain('readonly submission: unknown')
    expect(publicTypes).toContain("readonly kind: 'json-body'")
    expect(publicTypes).toContain('readonly body: string')
    // RFC-580: the workflow delete receipt (its closed `builtin` flag) moved into the workflow operation contracts.
    expect(
      readFileSync(
        resolve(sourceRoot, 'modules/resource-catalog/application/workflows/operationContracts.ts'),
        'utf8',
      ),
    ).toContain('readonly builtin: boolean')
    // RFC-589: the reference-label helper moved with the agent query contracts; it stays a closed (unexported) shape.
    const agentQueryContracts = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/application/agents/queryContracts.ts'),
      'utf8',
    )
    expect(agentQueryContracts).toContain('interface AgentReferenceLabel {')
    expect(agentQueryContracts).not.toContain('export interface AgentReferenceLabel {')
    expect(publicTypes).not.toContain('interface AgentReferenceLabel {')
    expect(route).not.toContain('UpdateAgentRequestSchema')
    expect(route).not.toContain('DeleteAgentSchema')
    expect(route).not.toContain('readDeleteBody')
    expect(route).toContain("kind: 'json-body'")
    expect(route).toContain('c.req.raw.text()')
    expect(application).toContain('UpdateAgentRequestSchema.safeParse(body)')
    expect(application).toContain('DeleteAgentSchema.safeParse(body)')
    expect(application).toContain("new ValidationError('invalid-json'")
    expect(application).toContain('requireResourceEdit')
    expect(application).toContain('requireResourceGovern')
    expect(application).toContain('assertDeleteConfirm(body, current.name)')
    expect(application).toContain('const commands = Object.freeze')
    expect(application).toContain('const queries: AgentQueries = Object.freeze')
    expect(application).toContain('const referenceQueries: AgentReferenceQueries = Object.freeze')
    expect(application).not.toContain("from '@/platform/persistence/sqlite/")
    expect(application).not.toContain('/infrastructure/')
    // RFC-359 W4-D14：Agent 仓库只有一份中立实现，不再有 legacy 包装的 SQLite 兼容岛。
    expect(repository).not.toContain("from './legacy/agent'")
    expect(repository).toContain('PersistenceDb')
    expect(repository).toContain('runResourceCatalogTransaction(')
    expect(repository).not.toMatch(/PostgresqlDatabaseClient|\bDbClient\b|dbTxSync/)
    expect(composition).toContain('createAgentApplication')
    expect(composition).toContain('composeAgentCatalogFromAdapters')
    expect(composition).toContain('export function composeAgentCatalog(')
    expect(composition).toContain('createAgentRepository({')
    expect(composition).toContain(
      "resourceCatalog: Pick<ProviderResourceCatalogComposition, 'authorization' | 'acl'>",
    )
    expect(composition).toContain(
      "composeProviderResourceAclOperationApplication<AgentOperationContext, 'agent', Agent>",
    )

    expect(composition).not.toContain('createSqliteAgentRepository')
    expect(composition).not.toContain('composePostgresqlAgentCatalog')
    expect(composition).not.toMatch(/composeResourceAclOperationApplication\b/)
    expect(composition).not.toContain('as DbClient')

    const updateCommandStart = application.indexOf('async update(')
    const parseUpdate = application.indexOf('parseUpdateSubmission(input)', updateCommandStart)
    const updateLoadVisible = application.indexOf(
      'const current = await loadVisible(authority, input.id)',
      parseUpdate,
    )
    const updateRequireEdit = application.indexOf(
      'await deps.access.requireResourceEdit(authority, current)',
      updateLoadVisible,
    )
    expect(updateCommandStart).toBeGreaterThanOrEqual(0)
    expect(parseUpdate).toBeGreaterThan(updateCommandStart)
    expect(updateLoadVisible).toBeGreaterThan(parseUpdate)
    expect(updateRequireEdit).toBeGreaterThan(updateLoadVisible)

    const deleteCommandStart = application.indexOf('async delete(')
    const deleteLoadVisible = application.indexOf(
      'const current = await loadVisible(authority, input.id)',
      deleteCommandStart,
    )
    const deleteRequireGovern = application.indexOf(
      'await deps.access.requireResourceGovern(authority, current)',
      deleteLoadVisible,
    )
    const confirmDelete = application.indexOf(
      'assertDeleteConfirm(body, current.name)',
      deleteRequireGovern,
    )
    const parseDelete = application.indexOf('parseDeleteSubmission(body)', confirmDelete)
    expect(deleteCommandStart).toBeGreaterThanOrEqual(0)
    expect(deleteLoadVisible).toBeGreaterThan(deleteCommandStart)
    expect(deleteRequireGovern).toBeGreaterThan(deleteLoadVisible)
    expect(confirmDelete).toBeGreaterThan(deleteRequireGovern)
    expect(parseDelete).toBeGreaterThan(confirmDelete)

    for (const operationId of [
      'agent-catalog.list-agents.v1',
      'agent-catalog.get-agent.v1',
      'agent-catalog.create-agent.v1',
      'agent-catalog.update-agent.v1',
      'agent-catalog.delete-agent.v1',
    ]) {
      expect(operations).toContain(operationId)
      expect(mcpBindings).toContain(operationId)
    }
    expect(operations).toContain('agent-catalog.rename-agent.v1')
    expect(operations).toContain('inputSchema: updateAgentInputSchema')
    expect(operations).toContain('inputSchema: deleteAgentInputSchema')
    expect(operations).toContain(
      'const agentCatalogResourceSchema = AgentSchema.extend({\n  name: z.string().min(1).check(utf16MaxLength(128)),\n})',
    )
    expect(operations).toContain('inputSchema: CreateAgentSchema')
    expect(operations).toContain('outputSchema: z.array(agentCatalogResourceSchema)')
    expect(operations).toContain('outputSchema: agentCatalogResourceSchema')
  })

  test('T5-S active HTTP binding executes the owned aggregate', () => {
    const sourceRoot = resolve(import.meta.dir, '../src')
    const route = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/inbound/http/skillRoutes.ts'),
      'utf8',
    )
    const application = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/application/skills/skillApplication.ts'),
      'utf8',
    )
    const repository = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/infrastructure/skillRepository.ts'),
      'utf8',
    )
    const composition = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/skillOperations.ts'),
      'utf8',
    )
    const operations = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/catalogOperationDescriptors.ts'),
      'utf8',
    )
    const publicTypes = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/public/types.ts'),
      'utf8',
    )
    // RFC-672: the MCP resource kinds bind the catalog's descriptor operations through refs declared next to the routes.
    const mcpBindings = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/inbound/http/operationRefs.ts'),
      'utf8',
    )

    expect(route).not.toContain("from '@/services/skill'")
    expect(route).not.toContain("from '@/services/skillVersion'")
    expect(route).not.toContain("from '@/services/skill-zip'")
    for (const contract of [
      'SkillOperationDescriptors',
      'SkillFileCommands',
      'SkillVersionCommands',
      'SkillQueries',
      'SkillFileQueries',
      'SkillVersionQueries',
      'SkillZipImportParticipant',
    ]) {
      expect(route).toContain(contract)
    }
    expect(route).not.toContain('SkillAclIdentityParticipant')
    expect(route).not.toContain('mountAclEndpoints')
    for (const consumer of [
      'descriptor: operations.create',
      'descriptor: operations.save',
      'descriptor: operations.delete',
      'descriptor: operations.list',
      'descriptor: operations.get',
      'descriptor: operations.content',
      'descriptor: operations.listFiles',
      'descriptor: operations.readFile',
      'descriptor: operations.writeFile',
      'descriptor: operations.deleteFile',
      'descriptor: operations.listVersions',
      'descriptor: operations.diffVersions',
      'descriptor: operations.getVersionContent',
      'descriptor: operations.restoreVersion',
      'descriptor: operations.getAcl',
      'descriptor: operations.updateAcl',
    ]) {
      expect(route).toContain(consumer)
    }
    expect(publicTypes).not.toContain('readonly submission: unknown')
    expect(publicTypes).toContain("readonly kind: 'json-body'")
    expect(application).toContain('CreateManagedSkillSchema.safeParse')
    expect(application).toContain('CombinedSaveSkillSchema.safeParse')
    expect(application).toContain('DeleteSkillSchema.safeParse')
    expect(application).toContain('WriteSkillFileSchema.safeParse')
    expect(application).toContain('RestoreSkillVersionSchema.safeParse')
    expect(application).toContain('deps.confirmations.assertResource(body, current.name)')
    expect(application).toContain('deps.access.requireResourceEdit')
    expect(application).toContain('deps.access.requireResourceGovern')
    expect(application).not.toContain("from '@/platform/persistence/sqlite/")
    expect(application).not.toContain('/infrastructure/')
    expect(repository).toContain("from '@/modules/resource-catalog/infrastructure/legacy/skill'")
    expect(repository).toContain(
      "from '@/modules/resource-catalog/infrastructure/legacy/skillVersion'",
    )
    expect(repository).toContain('explicit compatibility island')
    expect(composition).toContain('createSkillRepository')
    // RFC-359 W4-D23c：ZIP 导入参与者也只剩中立的一份，PostgreSQL 原生那份已退役。
    expect(composition).toContain('createSkillZipImportParticipant')
    expect(composition).not.toContain('createPostgresqlSkillZipImportParticipant')
    expect(composition).toContain('createSkillApplication')
    expect(composition).toContain('composeResourceAclOperationApplication')

    const deleteCommandStart = application.indexOf('async delete(')
    const loadVisible = application.indexOf(
      'const current = await loadVisible(authority, input.id)',
      deleteCommandStart,
    )
    const requireGovern = application.indexOf(
      'await deps.access.requireResourceGovern(authority, current)',
      loadVisible,
    )
    const parseSubmission = application.indexOf(
      'const body = jsonOrInvalid(input.submission.body)',
      requireGovern,
    )
    const confirmDelete = application.indexOf(
      'deps.confirmations.assertResource(body, current.name)',
      parseSubmission,
    )
    expect(deleteCommandStart).toBeGreaterThanOrEqual(0)
    expect(loadVisible).toBeGreaterThan(deleteCommandStart)
    expect(requireGovern).toBeGreaterThan(loadVisible)
    expect(parseSubmission).toBeGreaterThan(requireGovern)
    expect(confirmDelete).toBeGreaterThan(parseSubmission)

    for (const operationId of [
      'skill-catalog.list-skills.v1',
      'skill-catalog.get-skill.v1',
      'skill-catalog.create-skill.v1',
      'skill-catalog.save-skill.v1',
      'skill-catalog.delete-skill.v1',
    ]) {
      expect(operations).toContain(operationId)
      expect(mcpBindings).toContain(operationId)
    }
    for (const operationId of [
      'skill-catalog.get-skill-content.v1',
      'skill-catalog.list-skill-files.v1',
      'skill-catalog.read-skill-file.v1',
      'skill-catalog.write-skill-file.v1',
      'skill-catalog.delete-skill-file.v1',
      'skill-catalog.list-skill-versions.v1',
      'skill-catalog.diff-skill-versions.v1',
      'skill-catalog.get-skill-version-content.v1',
      'skill-catalog.restore-skill-version.v1',
    ]) {
      expect(operations).toContain(operationId)
    }
  })

  test('T5-WF active HTTP binding executes the owned aggregate', () => {
    const sourceRoot = resolve(import.meta.dir, '../src')
    const route = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/inbound/http/workflowRoutes.ts'),
      'utf8',
    )
    const application = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/application/workflows/workflowApplication.ts'),
      'utf8',
    )
    const repository = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/infrastructure/workflowRepository.ts'),
      'utf8',
    )
    const composition = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/workflowOperations.ts'),
      'utf8',
    )
    const operations = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/catalogOperationDescriptors.ts'),
      'utf8',
    )
    const publicTypes = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/public/types.ts'),
      'utf8',
    )
    // RFC-672: the MCP resource kinds bind the catalog's descriptor operations through refs declared next to the routes.
    const mcpBindings = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/inbound/http/operationRefs.ts'),
      'utf8',
    )

    expect(route).not.toContain("from '@/services/workflow'")
    expect(route).not.toContain("from '@/services/workflow.validator'")
    expect(route).not.toContain("from '@/services/resourceRefs'")
    for (const contract of [
      'WorkflowOperationDescriptors',
      'WorkflowQueries',
      'WorkflowValidationQueries',
    ]) {
      expect(route).toContain(contract)
    }
    expect(route).toContain('module.validationQueries.validateStored(')
    expect(route).toContain('module.validationQueries.validateDraft(')
    expect(route).not.toContain('WorkflowAclIdentityParticipant')
    expect(route).not.toContain('mountAclEndpoints')
    for (const consumer of [
      'descriptor: operations.create',
      'descriptor: operations.copy',
      'descriptor: operations.update',
      'descriptor: operations.delete',
      'descriptor: operations.list',
      'descriptor: operations.get',
      'descriptor: operations.getAcl',
      'descriptor: operations.updateAcl',
    ]) {
      expect(route).toContain(consumer)
    }
    expect(publicTypes).not.toContain('readonly submission: unknown')
    expect(publicTypes).toContain("readonly kind: 'json-body'")
    expect(application).toContain('CreateWorkflowSchema.safeParse')
    expect(application).toContain('UpdateWorkflowSchema.safeParse')
    expect(application).toContain('DeleteWorkflowSchema.safeParse')
    expect(application).not.toContain("from '@/platform/persistence/sqlite/")
    expect(application).not.toContain('/infrastructure/')
    // RFC-359 W4-D15：Workflow 仓库只有一份中立实现，不再有 legacy 包装的 SQLite 兼容岛。
    expect(repository).not.toContain(
      "from '@/modules/resource-catalog/infrastructure/legacy/workflow'",
    )
    expect(repository).toContain('PersistenceDb')
    expect(repository).toContain('runResourceCatalogTransaction(')
    expect(composition).toContain('createWorkflowRepository({')
    expect(composition).toContain('createWorkflowApplication')
    expect(composition).toContain('composeProviderResourceAclOperationApplication')
    expect(composition).not.toContain('createSqliteWorkflowRepository')

    const deleteCommandStart = application.indexOf('async delete(')
    const loadVisible = application.indexOf(
      'const current = await loadVisibleIdentity(authority, input.id)',
      deleteCommandStart,
    )
    const assertMutable = application.indexOf('deps.policy.assertMutable(current)', loadVisible)
    const requireGovern = application.indexOf(
      'await deps.access.requireResourceGovern(authority, current)',
      assertMutable,
    )
    const parseSubmission = application.indexOf(
      'const deletion = parseDeleteSubmission(jsonOrEmpty(input.submission.body))',
      requireGovern,
    )
    const confirmDelete = application.indexOf(
      'assertDeleteConfirm(deletion, current.name)',
      parseSubmission,
    )
    expect(deleteCommandStart).toBeGreaterThanOrEqual(0)
    expect(loadVisible).toBeGreaterThan(deleteCommandStart)
    expect(assertMutable).toBeGreaterThan(loadVisible)
    expect(requireGovern).toBeGreaterThan(assertMutable)
    expect(parseSubmission).toBeGreaterThan(requireGovern)
    expect(confirmDelete).toBeGreaterThan(parseSubmission)

    for (const operationId of [
      'workflow-catalog.list-workflows.v1',
      'workflow-catalog.get-workflow.v1',
      'workflow-catalog.create-workflow.v1',
      'workflow-catalog.update-workflow.v1',
      'workflow-catalog.delete-workflow.v1',
    ]) {
      expect(operations).toContain(operationId)
      expect(mcpBindings).toContain(operationId)
    }
    expect(operations).toContain('workflow-catalog.copy-workflow.v1')
  })

  test('统一 apply 引擎持有生命周期，七条写入臂留在 infrastructure', () => {
    const sourceRoot = resolve(import.meta.dir, '../src')
    // RFC-359（plan §5dy）：通用 bundle 引擎整条退役，这条判据只剩**一台**引擎要问。
    const postgresqlEngine = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/infrastructure/resourcePackageAtomicApply.ts'),
      'utf8',
    )
    const adapter = readFileSync(
      resolve(
        sourceRoot,
        'modules/resource-catalog/infrastructure/aggregateAdapters/postgresqlResourcePackageMutationParticipants.ts',
      ),
      'utf8',
    )
    const application = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/application/package/packageApplication.ts'),
      'utf8',
    )
    const composition = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/resourcePackageOperations.ts'),
      'utf8',
    )
    const providerComposition = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/resourcePackageProvider.ts'),
      'utf8',
    )
    const route = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/inbound/http/resourcePackageRoutes.ts'),
      'utf8',
    )
    const cli = readFileSync(resolve(sourceRoot, 'cli/package.ts'), 'utf8')

    expect(postgresqlEngine).toContain('resourceBundleApplies')
    expect(postgresqlEngine).toContain('input.mutationSessionFactory.create({')
    expect(postgresqlEngine).toContain('readSkillFile,')
    expect(postgresqlEngine).toContain('await session.prestage(item, { recordArtifact })')
    const mechanism = readFileSync(
      resolve(sourceRoot, 'platform/atomic-apply/stateMachine.ts'),
      'utf8',
    )
    expect(postgresqlEngine).toContain('createAtomicApply(')
    expect(mechanism).toContain("state: 'applying'")
    expect(mechanism).toContain('journal.compareAndSet(')
    // RFC-359 W11：提交事务改走中立会话（`databaseSessionFor(db).transaction(...)`）后，
    // 仍按 provider 命名事务句柄取参的 `bindTransaction` 经具名窄化 `catalogTransaction(transaction)`
    // 拿到同一个句柄（PostgreSQL 上就是驱动 `db.transaction` 回调里的那个对象），位置与次序不变。
    // 同 SQLite 侧 W4-D23b 的 `sqliteMembers(tx)`。
    expect(postgresqlEngine).toContain(
      'const transactionSession = session.bindTransaction(transaction)',
    )
    expect(postgresqlEngine).toContain(
      'await assertActiveHumanMappings(transactionSession.reader, humanMappings.activeUserIds)',
    )
    expect(postgresqlEngine).toContain('await session.rollForward({ artifacts, receipt })')
    expect(postgresqlEngine).toContain('await session.afterCommitted(receipt)')
    expect(postgresqlEngine).toContain(
      'await session.compensate({ artifacts, databaseCommitted: false })',
    )
    expect(postgresqlEngine).toContain('activeApplyIds: machine.activeJournalIds')

    // 「七条臂不得绕回 legacy 写服务」这条判据只剩两个被问对象（引擎 + 参与者）。
    for (const legacyWriter of [
      "@/services/agent'",
      "@/services/skill'",
      "@/services/skillVersion'",
      "@/services/mcp'",
      "@/services/plugin'",
      "@/services/workflow'",
      "@/services/workgroups'",
    ]) {
      expect(postgresqlEngine).not.toContain(legacyWriter)
      expect(adapter).not.toContain(legacyWriter)
    }
    expect(adapter).not.toContain("from '@/services/")

    for (const participant of [
      'agents',
      'skills',
      'mcps',
      'plugins',
      'workflows',
      'workgroups',
      'capabilityTemplates',
    ]) {
      expect(adapter).toContain(`${participant}:`)
      expect(postgresqlEngine).toContain(
        `session.participants.${participant}.prepareOpaque(operation)`,
      )
      expect(postgresqlEngine).toContain(
        `transactionSession.participants.${participant}.commit(prepared)`,
      )
    }
    expect(application).toContain('const commands: ResourcePackageCommands = Object.freeze')
    expect(application).toContain('const queries: ResourcePackageQueries = Object.freeze')
    expect(composition).toContain('createResourcePackageApplication')
    expect(composition).toContain('createResourcePackageOperationDescriptors')
    expect(composition).toContain('readonly execution: ResourcePackageExecutionAdapter')
    // RFC-359 —— 两台 apply 引擎合一后，SQLite 专属的 `composeSqliteResourcePackageProvider`
    // 已零生产消费者而退役；共享读面仍由同一个 `composeResourcePackageProvider` 装配，
    // 只是现在只有带写会话的那条组合根装它。
    expect(composition).not.toContain('composeSqliteResourcePackageProvider')
    expect(composition).toContain("from './resourcePackageProvider'")
    expect(composition).not.toContain('createResourcePackageReadPort')
    // RFC-667: the capability template rows come from the owner arm the provider is given.
    expect(providerComposition).toContain(
      'reads: createResourcePackageReadPort(input.db, input.accounts, input.capabilityTemplates)',
    )
    // RFC-370：同一 provider 的数据库、appHome 和所选内容 reader 一起转交。
    expect(providerComposition).toContain("from '../infrastructure/packageSkillTree'")
    expect(providerComposition).toContain(
      'readPackageSkillTree(input.db, input.appHome, skillId, content)',
    )
    // RFC-525: the package content is required (the package command gives the local reader).
    expect(providerComposition).toContain('const content = input.skillPackageContent\n')
    for (const source of [composition, providerComposition]) {
      expect(source).not.toMatch(
        /@\/services\/(?:bundle\/legacyResourcePackageMutationDependencies|resourcePackage\/(?:commit|export|parse|preview))/,
      )
    }
    for (const operationId of [
      'resource-catalog.inspect-package.v1',
      'resource-catalog.apply-package.v1',
      'resource-catalog.get-package-preview.v1',
      'resource-catalog.get-package-receipt.v1',
      'resource-catalog.export-agent-package.v1',
      'resource-catalog.export-skill-package.v1',
      'resource-catalog.export-mcp-package.v1',
      'resource-catalog.export-plugin-package.v1',
      'resource-catalog.export-workflow-package.v1',
      'resource-catalog.export-workgroup-package.v1',
      'resource-catalog.export-capability-template-package.v1',
    ]) {
      expect(
        readFileSync(
          resolve(
            sourceRoot,
            'modules/resource-catalog/composition/catalogOperationDescriptors.ts',
          ),
          'utf8',
        ),
      ).toContain(operationId)
    }
    expect(route).not.toContain("from '@/services/resourcePackage/")
    expect(cli).not.toContain("from '@/services/resourcePackage/")
    for (const consumer of [
      'catalog.operations.inspect',
      'catalog.operations.apply',
      'catalog.operations.getPreview',
      'catalog.operations.getReceipt',
      'catalog.operations.exports',
    ]) {
      expect(`${route}\n${cli}`).toContain(consumer)
    }
  })

  test('T8 binds classic aggregates and ResourcePackage through exact descriptors', () => {
    const sourceRoot = resolve(import.meta.dir, '../src')
    const publicOperationContracts = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/public/operations.ts'),
      'utf8',
    )
    const descriptorConstruction = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/catalogOperationDescriptors.ts'),
      'utf8',
    )
    for (const aggregate of [
      'Agent',
      'Skill',
      'Mcp',
      'Plugin',
      'Workflow',
      'Workgroup',
      'ResourcePackage',
    ]) {
      const builder = `create${aggregate}OperationDescriptors`
      expect(publicOperationContracts).not.toContain(builder)
      expect(descriptorConstruction).toContain(`export function ${builder}`)
    }
    const operationBindings = (route: string): string[] =>
      [
        ...route.matchAll(
          /descriptor:\s*(operations\.[A-Za-z][A-Za-z0-9]*),\s*\n\s*method:\s*'([^']+)',\s*\n\s*path:\s*'([^']+)'/gu,
        ),
      ]
        .map((match) => `${match[1]}|${match[2]}|${match[3]}`)
        .sort()
    const routeCases = [
      [
        // RFC-589: the agent and workgroup bindings moved into resource-catalog's inbound layer.
        'modules/resource-catalog/inbound/http/agentRoutes.ts',
        'agent',
        [
          'operations.list|GET|/api/agents',
          'operations.get|GET|/api/agents/:id',
          'operations.create|POST|/api/agents',
          'operations.update|PUT|/api/agents/:id',
          'operations.delete|DELETE|/api/agents/:id',
          'operations.rename|POST|/api/agents/:id/rename',
          'operations.getAcl|GET|/api/agents/:id/acl',
          'operations.updateAcl|PUT|/api/agents/:id/acl',
        ],
      ],
      [
        'modules/resource-catalog/inbound/http/mcpRoutes.ts',
        'mcp',
        [
          'operations.list|GET|/api/mcps',
          'operations.get|GET|/api/mcps/:id',
          'operations.create|POST|/api/mcps',
          'operations.update|PUT|/api/mcps/:id',
          'operations.delete|DELETE|/api/mcps/:id',
          'operations.rename|POST|/api/mcps/:id/rename',
          'operations.getAcl|GET|/api/mcps/:id/acl',
          'operations.updateAcl|PUT|/api/mcps/:id/acl',
        ],
      ],
      [
        'modules/resource-catalog/inbound/http/pluginRoutes.ts',
        'plugin',
        [
          'operations.list|GET|/api/plugins',
          'operations.get|GET|/api/plugins/:id',
          'operations.create|POST|/api/plugins',
          'operations.update|PUT|/api/plugins/:id',
          'operations.delete|DELETE|/api/plugins/:id',
          'operations.rename|POST|/api/plugins/:id/rename',
          'operations.checkUpdate|POST|/api/plugins/:id/check-update',
          'operations.upgrade|POST|/api/plugins/:id/upgrade',
          'operations.getAcl|GET|/api/plugins/:id/acl',
          'operations.updateAcl|PUT|/api/plugins/:id/acl',
        ],
      ],
      [
        'modules/resource-catalog/inbound/http/skillRoutes.ts',
        'skill',
        [
          'operations.list|GET|/api/skills',
          'operations.create|POST|/api/skills',
          'operations.get|GET|/api/skills/:id',
          'operations.delete|DELETE|/api/skills/:id',
          'operations.content|GET|/api/skills/:id/content',
          'operations.save|POST|/api/skills/:id/save',
          'operations.listFiles|GET|/api/skills/:id/files',
          'operations.readFile|GET|/api/skills/:id/file',
          'operations.writeFile|PUT|/api/skills/:id/file',
          'operations.deleteFile|DELETE|/api/skills/:id/file',
          'operations.listVersions|GET|/api/skills/:id/versions',
          'operations.diffVersions|GET|/api/skills/:id/versions/diff',
          'operations.getVersionContent|GET|/api/skills/:id/versions/:v/content',
          'operations.restoreVersion|POST|/api/skills/:id/versions/:v/restore',
          'operations.getAcl|GET|/api/skills/:id/acl',
          'operations.updateAcl|PUT|/api/skills/:id/acl',
        ],
      ],
      [
        'modules/resource-catalog/inbound/http/workflowRoutes.ts',
        'workflow',
        [
          'operations.list|GET|/api/workflows',
          'operations.get|GET|/api/workflows/:id',
          'operations.create|POST|/api/workflows',
          'operations.copy|POST|/api/workflows/:id/copy',
          'operations.update|PUT|/api/workflows/:id',
          'operations.delete|DELETE|/api/workflows/:id',
          'operations.getAcl|GET|/api/workflows/:id/acl',
          'operations.updateAcl|PUT|/api/workflows/:id/acl',
        ],
      ],
      [
        'modules/resource-catalog/inbound/http/workgroupRoutes.ts',
        'workgroup',
        [
          'operations.list|GET|/api/workgroups',
          'operations.get|GET|/api/workgroups/:id',
          'operations.create|POST|/api/workgroups',
          'operations.copy|POST|/api/workgroups/:id/copy',
          'operations.update|PUT|/api/workgroups/:id',
          'operations.delete|DELETE|/api/workgroups/:id',
          'operations.rename|POST|/api/workgroups/:id/rename',
          'operations.getAcl|GET|/api/workgroups/:id/acl',
          'operations.updateAcl|PUT|/api/workgroups/:id/acl',
        ],
      ],
    ] as const
    for (const [file, resource, expectedBindings] of routeCases) {
      const route = readFileSync(resolve(sourceRoot, file), 'utf8')
      expect(operationBindings(route), file).toEqual([...expectedBindings].sort())
      expect(route.split('registerOperationRoute(app, {').length - 1).toBe(expectedBindings.length)
      expect(route).toContain('descriptor: operations.getAcl')
      expect(route).toContain('descriptor: operations.updateAcl')
      expect(route).not.toContain('mountAclEndpoints')

      const catalog = resource === 'mcp' ? 'mcp' : resource
      const operationPrefix = `${catalog}-catalog`
      const operations = readFileSync(
        resolve(sourceRoot, 'modules/resource-catalog/composition/catalogOperationDescriptors.ts'),
        'utf8',
      )
      expect(operations).toContain(`${operationPrefix}.get-${resource}-acl.v1`)
      expect(operations).toContain(`${operationPrefix}.update-${resource}-acl.v1`)
    }

    const packageRoute = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/inbound/http/resourcePackageRoutes.ts'),
      'utf8',
    )
    const packageCli = readFileSync(resolve(sourceRoot, 'cli/package.ts'), 'utf8')
    // RFC-672: the MCP resource kinds' refs to these descriptor operations sit next to the routes.
    const bindings = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/inbound/http/operationRefs.ts'),
      'utf8',
    )
    const aclApplication = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/application/resourceAcl.ts'),
      'utf8',
    )
    const aclComposition = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/resourceAcl.ts'),
      'utf8',
    )
    const publicParticipants = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/public/participants.ts'),
      'utf8',
    )

    const packageBindings = [
      ...packageRoute.matchAll(
        /descriptor:\s*(deps\.catalog\.operations\.(?:exports\.)?[A-Za-z_][A-Za-z0-9_]*),\s*\n\s*method:\s*'([^']+)',\s*\n\s*path:\s*'([^']+)'/gu,
      ),
    ]
      .map((match) => `${match[1]}|${match[2]}|${match[3]}`)
      .sort()
    expect(packageBindings).toEqual(
      [
        'deps.catalog.operations.exports.agent|GET|/api/agents/:id/export-package',
        'deps.catalog.operations.exports.skill|GET|/api/skills/:id/export-package',
        'deps.catalog.operations.exports.mcp|GET|/api/mcps/:id/export-package',
        'deps.catalog.operations.exports.plugin|GET|/api/plugins/:id/export-package',
        'deps.catalog.operations.exports.workflow|GET|/api/workflows/:id/export-package',
        'deps.catalog.operations.exports.workgroup|GET|/api/workgroups/:id/export-package',
        'deps.catalog.operations.exports.capability_template|GET|/api/capability-templates/:id/export-package',
        'deps.catalog.operations.inspect|POST|/api/resource-packages/preview',
        'deps.catalog.operations.apply|POST|/api/resource-packages/commit',
      ].sort(),
    )
    expect(packageRoute.split('registerOperationRoute(app, {').length - 1).toBe(
      packageBindings.length,
    )
    expect(packageRoute).not.toContain('registerRoute(')
    expect(packageRoute.split('middleware: resourcePackageBodyLimit').length - 1).toBe(2)
    expect(packageRoute).not.toContain('registerRouteMiddleware')
    expect(packageCli).toContain('catalog.operations.exports[type]')
    for (const catalog of ['agent', 'skill', 'mcp', 'plugin', 'workflow', 'workgroup'])
      expect(bindings).toContain(`id: '${catalog}-catalog.`)

    const initialLoad = aclApplication.indexOf('const row = await loadVisible(authority, input.id)')
    const parseSubmission = aclApplication.indexOf(
      'const body = parseResourceAclSubmission(input)',
      initialLoad,
    )
    const freshVisibility = aclApplication.indexOf(
      'if (!(await deps.canView(authority, fresh))) throw notFound()',
      parseSubmission,
    )
    const builtinGuard = aclApplication.indexOf('deps.assertMutable(fresh)', freshVisibility)
    const update = aclApplication.indexOf(
      'return deps.update(authority, fresh, body, updatedAt)',
      builtinGuard,
    )
    const afterUpdated = aclApplication.indexOf('await deps.afterUpdated?.(row.id)', update)
    expect(initialLoad).toBeGreaterThanOrEqual(0)
    expect(parseSubmission).toBeGreaterThan(initialLoad)
    expect(freshVisibility).toBeGreaterThan(parseSubmission)
    expect(builtinGuard).toBeGreaterThan(freshVisibility)
    expect(update).toBeGreaterThan(builtinGuard)
    expect(afterUpdated).toBeGreaterThan(update)
    expect(aclApplication).toContain('deps.linearizer.runExclusive')
    // RFC-649: the composition announces through the notice it is handed; bootstrap binds the reason.
    expect(aclComposition).toContain('input.aclChangeNotice.aclChanged()')
    expect(aclComposition).toContain('assertNotBuiltin(input.type, row)')

    for (const retired of ['Agent', 'Skill', 'Plugin', 'Workflow', 'Workgroup']) {
      expect(publicParticipants).not.toContain(`${retired}AclIdentityParticipant`)
    }
    for (const retired of ['agent', 'skill', 'plugin', 'workflow', 'workgroup']) {
      expect(
        existsSync(
          resolve(
            sourceRoot,
            `modules/resource-catalog/application/participants/${retired}AclIdentity.ts`,
          ),
        ),
      ).toBe(false)
    }
    expect(publicParticipants).toContain('interface McpAclIdentityParticipant')

    const mcpComposition = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/mcpOperations.ts'),
      'utf8',
    )
    const workflowComposition = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/workflowOperations.ts'),
      'utf8',
    )
    const workgroupComposition = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/composition/workgroupOperations.ts'),
      'utf8',
    )
    // RFC-359 W4-D16：ACL 写事务里的运行时测试失效经目录 lifecycle 接入，两个 provider 同一份。
    // RFC-504: the lifecycle moved to infrastructure with the transitions it runs; the composition file re-exports it.
    const mcpTransitions = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/infrastructure/mcpRuntimeTestTransitions.ts'),
      'utf8',
    )
    expect(mcpTransitions).toContain('await transitionMcpAclRuntimeTests(transaction, {')
    expect(mcpTransitions).toContain('export function mcpAclRuntimeTestLifecycle(')
    expect(mcpComposition).toContain(
      "export { mcpAclRuntimeTestLifecycle } from '../infrastructure/mcpRuntimeTestTransitions'",
    )
    expect(mcpComposition).toContain('runtime.reconcileDurableIntents()')
    // RFC-668: the ACL-updated frame goes to the application's topic the composition is handed.
    expect(workflowComposition).toContain('input.realtime.publish({')
    expect(workflowComposition).toContain("type: 'workflow.acl.updated'")
    expect(workgroupComposition).toContain('input.realtime.publish({')
    expect(workgroupComposition).toContain("type: 'workgroup.acl.updated'")
  })

  test('T9 retires zero-consumer W4-C public and facade debt', () => {
    const sourceRoot = resolve(import.meta.dir, '../src')
    const commands = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/public/commands.ts'),
      'utf8',
    )
    const queries = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/public/queries.ts'),
      'utf8',
    )
    const participants = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/public/participants.ts'),
      'utf8',
    )
    const publicTypes = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/public/types.ts'),
      'utf8',
    )
    const authorization = readFileSync(
      resolve(
        sourceRoot,
        'modules/resource-catalog/application/participants/resourceAuthorization.ts',
      ),
      'utf8',
    )
    const catalogQuery = readFileSync(
      resolve(sourceRoot, 'modules/resource-catalog/infrastructure/catalogQuery.ts'),
      'utf8',
    )
    const maintenanceWorker = readFileSync(
      resolve(sourceRoot, 'bootstrap/maintenanceWorkerGraph.ts'),
      'utf8',
    )
    const daemonStart = readDaemonGraphSource()
    const moduleRoot = resolve(sourceRoot, 'modules/resource-catalog')
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = resolve(dir, entry.name)
        return entry.isDirectory() ? walk(path) : entry.name.endsWith('.ts') ? [path] : []
      })
    const moduleSources = walk(moduleRoot)
      .map((path) => readFileSync(path, 'utf8'))
      .join('\n')
    const routeConsumerContracts = new Map<string, readonly string[]>([
      [
        // RFC-589: the agent and workgroup bindings moved into resource-catalog's inbound layer.
        'modules/resource-catalog/inbound/http/agentRoutes.ts',
        [
          'CreateAgentCatalogInput',
          'UpdateAgentCatalogInput',
          'DeleteAgentCatalogInput',
          'DeleteAgentCatalogReceipt',
          'RenameAgentCatalogInput',
          'GetResourceAclCatalogInput',
          'UpdateResourceAclCatalogInput',
        ],
      ],
      [
        'modules/resource-catalog/inbound/http/skillRoutes.ts',
        [
          'CreateSkillCatalogInput',
          'SaveSkillCatalogInput',
          'DeleteSkillCatalogInput',
          'DeleteSkillCatalogReceipt',
        ],
      ],
      [
        'modules/resource-catalog/inbound/http/mcpRoutes.ts',
        [
          'CreateMcpCatalogInput',
          'UpdateMcpCatalogInput',
          'DeleteMcpCatalogInput',
          'DeleteMcpCatalogReceipt',
          'RenameMcpCatalogInput',
        ],
      ],
      [
        'modules/resource-catalog/inbound/http/pluginRoutes.ts',
        [
          'CreatePluginCatalogInput',
          'UpdatePluginCatalogInput',
          'DeletePluginCatalogInput',
          'DeletePluginCatalogReceipt',
          'RenamePluginCatalogInput',
          'CheckPluginUpdateCatalogInput',
          'CheckPluginUpdateCatalogReceipt',
          'UpgradePluginCatalogInput',
          'UpgradePluginCatalogReceipt',
        ],
      ],
      [
        'modules/resource-catalog/inbound/http/workflowRoutes.ts',
        [
          'CreateWorkflowCatalogInput',
          'CopyWorkflowCatalogInput',
          'UpdateWorkflowCatalogInput',
          'UpdateWorkflowCatalogReceipt',
          'DeleteWorkflowCatalogInput',
          'DeleteWorkflowCatalogReceipt',
        ],
      ],
      [
        'modules/resource-catalog/inbound/http/workgroupRoutes.ts',
        [
          'CreateWorkgroupCatalogInput',
          'CopyWorkgroupCatalogInput',
          'UpdateWorkgroupCatalogInput',
          'UpdateWorkgroupCatalogReceipt',
          'DeleteWorkgroupCatalogInput',
          'DeleteWorkgroupCatalogReceipt',
          'RenameWorkgroupCatalogInput',
        ],
      ],
    ])

    expect(commands).not.toContain('ResourceAclCommands')
    for (const internalCommand of [
      'AgentCommands',
      'McpCommands',
      'PluginCommands',
      'PluginUpdateCommands',
      'SkillCommands',
      'WorkflowCommands',
      'WorkgroupCommands',
    ]) {
      expect(commands).not.toContain(`export interface ${internalCommand}`)
    }
    for (const retiredQuery of [
      'export interface ResourceAclQuery',
      'export interface ResourceAuthorizationQuery',
    ]) {
      expect(queries).not.toContain(retiredQuery)
    }
    expect(queries).toContain('export interface ResourceCatalogQuery')
    expect(participants).not.toContain('export interface ResourceAuthorizationInTx')
    for (const internalLeaf of [
      'DemoResourceCatalogWorkflowSample',
      'DemoResourceCatalogOccupiedIdWarning',
    ]) {
      expect(participants).not.toContain(`export interface ${internalLeaf}`)
    }
    // RFC-359 W4-D4：scope 访问 participant 的唯一 owner 工厂与它要的两件事实读取器留在 application。
    expect(authorization).toContain('export function createResourceScopeAccessParticipant')
    expect(authorization).toContain('interface ResourceScopeAccessReads')
    expect(authorization).not.toContain('trustedResourceAuthorizations')
    expect(catalogQuery).toContain('interface ResourceCatalogQueryDependencies')
    expect(catalogQuery).toContain("from '../public/queries'")
    for (const retiredExport of [
      '  ACL_CATALOG_KINDS,',
      '  CATALOG_SELECTOR_KINDS,',
      '  GRANT_TARGET_KINDS,',
      '  type GrantTargetRef,',
      '  type ResourceSummaryRevisionByKind,',
      '  type AclCatalogKind,',
      '  type CatalogResourceRef,',
      '  type GrantTargetKind,',
      '  asAclCatalogKind,',
      '  asCatalogSelectorKind,',
      '  resourceRef,',
      '  resourceSummaryRevisionEquals,',
    ]) {
      expect(publicTypes).not.toContain(retiredExport)
    }
    for (const retiredType of [
      'export interface ResourceAclTarget',
      'export interface GetResourceAclRequest',
      'export interface UpdateResourceAclRequest',
      'export type ResourceAclDocument',
      'export type WorkflowCatalogResource',
      'export type WorkgroupCatalogResource',
    ]) {
      expect(publicTypes).not.toContain(retiredType)
    }
    expect(publicTypes).toContain('export type ResourceCatalogCursor')
    expect(publicTypes).toContain('export type ResourceSummary')
    expect(publicTypes).toContain('export interface ResourceSummaryQuery')
    expect(publicTypes).toContain('export interface ResourceSummaryPage')
    for (const internalLeaf of [
      'AgentResourceDisplayRef',
      'AgentResourceDisplayIssue',
      'AgentResourceClosureIssue',
      'AgentResourceRefKind',
      'AgentResourceIssueCode',
      'AgentResourceDisplayState',
    ]) {
      expect(publicTypes).not.toContain(`export interface ${internalLeaf}`)
      expect(publicTypes).not.toContain(`export type ${internalLeaf}`)
    }
    for (const [route, contracts] of routeConsumerContracts) {
      const routeSource = readFileSync(resolve(sourceRoot, route), 'utf8')
      for (const contract of contracts) expect(routeSource).toContain(contract)
    }
    expect(maintenanceWorker).toContain('createAtomicApplyRecovery')
    expect(maintenanceWorker).toContain('resourcePackageRecoveryScene')
    expect(
      readFileSync(resolve(sourceRoot, 'bootstrap/daemonModules/resourceCatalog.ts'), 'utf8'),
    ).toContain('SkillCatalogBootParticipant')
    expect(daemonStart).toContain('skillCatalogBoot')
    // RFC-376: zero-consumer public symbols are report-only; the C7 ledger is retired.
    expect(existsSync(resolve(sourceRoot, 'services/resourceAccessPolicy.ts'))).toBe(false)
    expect(moduleSources).not.toContain("from '@/services/resourceAcl'")
  })
})
